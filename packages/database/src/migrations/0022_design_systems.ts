import { sql, type Kysely } from 'kysely';

/**
 * Design systems, designer roles and implemented-UI review (PRD DES-002, DES-005, DES-006,
 * DES-008; ADR-0040).
 *
 * - member_roles: design roles a person holds in a tenant (creative_director, product_designer),
 *   one row per (membership, role), written by owners and admins only.
 * - agents.design_role: creative_director | product_designer | none.
 * - design_concepts: the author must hold a designer role (checked in the database as well).
 * - design_reviews: an approval is recorded by the caller, who is an owner, admin or creative
 *   director and neither the concept's author nor the brief's author.
 * - design_systems / design_system_versions (immutable, semantic version, validated W3C token
 *   subset, components, digest) / project_design_systems (one adopted version per project).
 * - design_briefs: the project's adopted version when the brief was created and the
 *   implementation deviation threshold (default 0.15 of pixels).
 * - design_renders: the design system version whose tokens were injected.
 * - design_impl_reviews / design_impl_renders: the implemented page rendered with the same
 *   contained renderer and compared with the approved concept's renders (approved concept →
 *   pull request → implementation render, DES-008). A deviation over the threshold or a new
 *   critical/serious accessibility finding needs a human design re-review.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- Constraint validation and defaults below must see every row (see 0015).
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE design_briefs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE design_renders NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ roles (DES-002)
CREATE TABLE member_roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('creative_director','product_designer')),
  assigned_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id, role),
  FOREIGN KEY (tenant_id, user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER member_roles_immutable BEFORE UPDATE ON member_roles FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE agents ADD COLUMN design_role text NOT NULL DEFAULT 'none'
  CHECK (design_role IN ('creative_director','product_designer','none'));
GRANT UPDATE (design_role) ON agents TO app_runtime;

-- A concept's author holds a designer role. Runs as the caller: the API sees the tenant's
-- member_roles, the worker sees its own agent; anything not visible is refused (fail closed).
CREATE FUNCTION design_concept_author_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.author_type = 'agent' THEN
    IF NOT EXISTS (SELECT 1 FROM agents a WHERE a.id = NEW.author_id AND a.tenant_id = NEW.tenant_id
                     AND a.company_id = NEW.company_id AND a.design_role IN ('creative_director','product_designer')) THEN
      RAISE EXCEPTION 'the concept author holds no design role' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF NOT EXISTS (SELECT 1 FROM member_roles r WHERE r.tenant_id = NEW.tenant_id AND r.user_id = NEW.author_id
                      AND r.role IN ('creative_director','product_designer')) THEN
    RAISE EXCEPTION 'the concept author holds no design role' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER design_concepts_author_guard BEFORE INSERT ON design_concepts
  FOR EACH ROW EXECUTE FUNCTION design_concept_author_guard();

-- An approval is the caller's own, by an owner/admin or creative director, never an author.
CREATE FUNCTION design_review_approver_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.decision = 'approved' THEN
    IF NEW.reviewer_id IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'an approval is recorded by the reviewer' USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF coalesce(auth.membership_role(NEW.tenant_id), '') NOT IN ('owner','admin')
       AND NOT EXISTS (SELECT 1 FROM member_roles r WHERE r.tenant_id = NEW.tenant_id
                         AND r.user_id = NEW.reviewer_id AND r.role = 'creative_director') THEN
      RAISE EXCEPTION 'approving a design needs the creative director role or owner/admin'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    IF EXISTS (SELECT 1 FROM design_concepts c WHERE c.id = NEW.concept_id AND c.author_type = 'human'
                 AND c.author_id = NEW.reviewer_id)
       OR EXISTS (SELECT 1 FROM design_briefs b WHERE b.id = NEW.brief_id AND b.created_by = NEW.reviewer_id) THEN
      RAISE EXCEPTION 'an author cannot approve their own design' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER design_reviews_approver_guard BEFORE INSERT ON design_reviews
  FOR EACH ROW EXECUTE FUNCTION design_review_approver_guard();

-- ------------------------------------------------------------------ design systems (DES-005)
CREATE TABLE design_systems (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, name),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE TRIGGER design_systems_immutable BEFORE UPDATE OR DELETE ON design_systems FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE design_system_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  design_system_id uuid NOT NULL,
  semver text NOT NULL CHECK (semver ~ '^(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]{0,5})$'),
  tokens jsonb NOT NULL CHECK (jsonb_typeof(tokens) = 'object' AND octet_length(tokens::text) <= 200000),
  components jsonb NOT NULL CHECK (jsonb_typeof(components) = 'array' AND jsonb_array_length(components) <= 50
                                   AND octet_length(components::text) <= 2500000),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  published_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, design_system_id, semver),
  FOREIGN KEY (tenant_id, company_id, design_system_id) REFERENCES design_systems (tenant_id, company_id, id)
);
CREATE TRIGGER design_system_versions_immutable BEFORE UPDATE OR DELETE ON design_system_versions FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE project_design_systems (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  design_system_version_id uuid NOT NULL,
  adopted_by uuid NOT NULL,
  adopted_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, project_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, design_system_version_id) REFERENCES design_system_versions (tenant_id, company_id, id)
);
CREATE TRIGGER project_design_systems_versioned BEFORE UPDATE ON project_design_systems FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();
CREATE FUNCTION project_design_system_scope_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.project_id) IS DISTINCT FROM (OLD.company_id, OLD.project_id) THEN
    RAISE EXCEPTION 'an adoption keeps its project' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER project_design_systems_scope BEFORE UPDATE ON project_design_systems
  FOR EACH ROW EXECUTE FUNCTION project_design_system_scope_guard();

ALTER TABLE design_briefs
  ADD COLUMN design_system_version_id uuid,
  ADD COLUMN deviation_threshold double precision NOT NULL DEFAULT 0.15
    CHECK (deviation_threshold >= 0 AND deviation_threshold <= 1);
ALTER TABLE design_briefs ADD CONSTRAINT design_briefs_design_system_fk
  FOREIGN KEY (tenant_id, company_id, design_system_version_id) REFERENCES design_system_versions (tenant_id, company_id, id);
ALTER TABLE design_renders ADD COLUMN design_system_version_id uuid;
ALTER TABLE design_renders ADD CONSTRAINT design_renders_design_system_fk
  FOREIGN KEY (tenant_id, company_id, design_system_version_id) REFERENCES design_system_versions (tenant_id, company_id, id);

-- ------------------------------------------------------------------ implemented-UI review (DES-006/008)
CREATE TABLE design_impl_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  brief_id uuid NOT NULL,
  concept_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  html_artifact_id uuid NOT NULL,
  design_system_version_id uuid,
  status text NOT NULL CHECK (status IN ('passed','re_review_required','deviation_approved','deviation_rejected','render_failed')),
  deviation_score double precision CHECK (deviation_score >= 0 AND deviation_score <= 1),
  threshold double precision NOT NULL CHECK (threshold >= 0 AND threshold <= 1),
  new_blocking_a11y integer CHECK (new_blocking_a11y >= 0),
  failure_reason text CHECK (length(failure_reason) BETWEEN 1 AND 500),
  renderer text NOT NULL,
  requested_by uuid NOT NULL,
  decided_by uuid,
  decision_notes text CHECK (length(decision_notes) BETWEEN 1 AND 5000),
  decided_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, brief_id) REFERENCES design_briefs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, concept_id) REFERENCES design_concepts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, html_artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, design_system_version_id) REFERENCES design_system_versions (tenant_id, company_id, id),
  CHECK ((status = 'render_failed') = (failure_reason IS NOT NULL)),
  CHECK ((status = 'render_failed') = (deviation_score IS NULL)),
  CHECK ((status = 'render_failed') = (new_blocking_a11y IS NULL)),
  CHECK ((status IN ('deviation_approved','deviation_rejected'))
         = (decided_by IS NOT NULL AND decision_notes IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (decided_by IS DISTINCT FROM requested_by)
);
CREATE INDEX design_impl_reviews_pr_idx ON design_impl_reviews (tenant_id, pull_request_id, created_at);
CREATE TRIGGER design_impl_reviews_versioned BEFORE UPDATE ON design_impl_reviews FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- Only a pending re-review is decided, once, by the caller: an owner/admin or creative director
-- who did not request the review. Everything else on the row is fixed.
CREATE FUNCTION design_impl_review_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_decision constant text[] := ARRAY['status','decided_by','decision_notes','decided_at','version','updated_at'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'design_impl_reviews rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - v_decision) IS DISTINCT FROM (to_jsonb(OLD) - v_decision) THEN
    RAISE EXCEPTION 'design_impl_reviews rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.status <> 're_review_required' OR NEW.status NOT IN ('deviation_approved','deviation_rejected') THEN
    RAISE EXCEPTION 'illegal implementation review transition % > %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.decided_by IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'a re-review is decided by the caller' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF coalesce(auth.membership_role(NEW.tenant_id), '') NOT IN ('owner','admin')
     AND NOT EXISTS (SELECT 1 FROM member_roles r WHERE r.tenant_id = NEW.tenant_id
                       AND r.user_id = NEW.decided_by AND r.role = 'creative_director') THEN
    RAISE EXCEPTION 'a design re-review needs the creative director role or owner/admin'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER design_impl_reviews_guard BEFORE UPDATE OR DELETE ON design_impl_reviews
  FOR EACH ROW EXECUTE FUNCTION design_impl_review_guard();

CREATE TABLE design_impl_renders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  review_id uuid NOT NULL,
  viewport text NOT NULL CHECK (viewport IN ('desktop','narrow')),
  width integer NOT NULL CHECK (width > 0),
  height integer NOT NULL CHECK (height > 0),
  screenshot_artifact_id uuid NOT NULL,
  concept_screenshot_artifact_id uuid NOT NULL,
  deviation double precision NOT NULL CHECK (deviation >= 0 AND deviation <= 1),
  differing_pixels integer NOT NULL CHECK (differing_pixels >= 0),
  total_pixels integer NOT NULL CHECK (total_pixels > 0 AND differing_pixels <= total_pixels),
  a11y_critical integer NOT NULL CHECK (a11y_critical >= 0),
  a11y_serious integer NOT NULL CHECK (a11y_serious >= 0),
  a11y_violations jsonb NOT NULL CHECK (jsonb_typeof(a11y_violations) = 'array'),
  new_blocking jsonb NOT NULL CHECK (jsonb_typeof(new_blocking) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, review_id, viewport),
  FOREIGN KEY (tenant_id, company_id, review_id) REFERENCES design_impl_reviews (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, screenshot_artifact_id) REFERENCES artifacts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, concept_screenshot_artifact_id) REFERENCES artifacts (tenant_id, company_id, id)
);
CREATE TRIGGER design_impl_renders_immutable BEFORE UPDATE OR DELETE ON design_impl_renders FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS + grants
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['member_roles','design_systems','design_system_versions','project_design_systems',
                           'design_impl_reviews','design_impl_renders'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON %I FROM PUBLIC, app_runtime', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['design_systems','design_system_versions','project_design_systems',
                           'design_impl_reviews','design_impl_renders'] LOOP
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;
-- Members read design roles; only owners and admins assign or remove them, as themselves.
CREATE POLICY member_roles_runtime ON member_roles FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY member_roles_runtime_assign ON member_roles FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND assigned_by = auth.current_user_id()
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));
CREATE POLICY member_roles_runtime_remove ON member_roles FOR DELETE TO app_runtime
  USING (tenant_id = auth.current_tenant_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'));

GRANT SELECT, INSERT, DELETE ON member_roles TO app_runtime;
GRANT SELECT, INSERT ON design_systems, design_system_versions, design_impl_renders TO app_runtime;
GRANT SELECT, INSERT, UPDATE (design_system_version_id, adopted_by, adopted_at) ON project_design_systems TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, decided_by, decision_notes, decided_at) ON design_impl_reviews TO app_runtime;

ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE design_briefs FORCE ROW LEVEL SECURITY;
ALTER TABLE design_renders FORCE ROW LEVEL SECURITY;
`.execute(db);
}
