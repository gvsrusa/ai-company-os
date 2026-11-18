import { sql, type Kysely } from 'kysely';

/**
 * M5 reuse, impact and cross-team capability requests (PRD LIF-006/007, INT-009/010,
 * CAP-001..011, SEC-010, NFR-012; SAD §9.4, §13.2A, §13.3).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ access grants (ADR-0026)
CREATE TABLE access_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  consumer_application_id uuid NOT NULL,
  provider_application_id uuid NOT NULL,
  interface_id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('development','staging','production')),
  operations text[] NOT NULL CHECK (cardinality(operations) BETWEEN 1 AND 100),
  justification text NOT NULL CHECK (length(justification) BETWEEN 1 AND 2000),
  status text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested','approved','rejected','revoked')),
  requested_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text CHECK (length(decision_reason) <= 2000),
  expires_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK (consumer_application_id <> provider_application_id),
  CHECK (status = 'requested' OR (decided_by IS NOT NULL AND decided_at IS NOT NULL)),
  CHECK (status <> 'approved' OR expires_at IS NOT NULL),
  CHECK (decided_by IS NULL OR decided_by <> requested_by),
  FOREIGN KEY (tenant_id, company_id, consumer_application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, provider_application_id, interface_id) REFERENCES interfaces (tenant_id, application_id, id)
);
CREATE INDEX access_grants_consumer_idx ON access_grants (tenant_id, consumer_application_id);
CREATE TRIGGER access_grants_versioned BEFORE UPDATE ON access_grants FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- Deployed-application identity (SEC-010): distinct from humans and agents; secret stored as hash.
CREATE TABLE service_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  client_id text NOT NULL UNIQUE CHECK (client_id ~ '^svc_[A-Za-z0-9_-]{16,64}$'),
  secret_sha256 text NOT NULL CHECK (secret_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  environment text NOT NULL CHECK (environment IN ('development','staging','production')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id)
);

-- ------------------------------------------------------------------ change impact (LIF-006)
CREATE TABLE change_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  interface_id uuid NOT NULL,
  application_id uuid NOT NULL,
  baseline_version_id uuid NOT NULL,
  candidate_semantic_version text NOT NULL,
  candidate_digest text NOT NULL CHECK (candidate_digest ~ '^sha256:[0-9a-f]{64}$'),
  candidate_contract_artifact_id uuid NOT NULL,
  compatibility text NOT NULL CHECK (compatibility IN ('compatible','potentially_breaking','breaking','unknown')),
  findings jsonb NOT NULL CHECK (jsonb_typeof(findings) = 'array'),
  rules_version text NOT NULL,
  known_consumers jsonb NOT NULL CHECK (jsonb_typeof(known_consumers) = 'array'),
  coverage_note text NOT NULL,
  required_checks jsonb NOT NULL CHECK (jsonb_typeof(required_checks) = 'array'),
  status text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','rejected','superseded','published')),
  proposed_by uuid NOT NULL,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text CHECK (length(decision_reason) <= 2000),
  published_version_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK (decided_by IS NULL OR decided_by <> proposed_by),
  FOREIGN KEY (tenant_id, application_id, interface_id) REFERENCES interfaces (tenant_id, application_id, id),
  FOREIGN KEY (tenant_id, application_id, baseline_version_id) REFERENCES interface_versions (tenant_id, application_id, id),
  FOREIGN KEY (tenant_id, company_id, candidate_contract_artifact_id) REFERENCES artifacts (tenant_id, company_id, id)
);
CREATE TRIGGER change_proposals_versioned BEFORE UPDATE ON change_proposals FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- ------------------------------------------------------------------ task dependencies (CAP-005)
CREATE TABLE task_dependencies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  depends_on_task_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, task_id, depends_on_task_id),
  CHECK (task_id <> depends_on_task_id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, depends_on_task_id) REFERENCES tasks (tenant_id, company_id, id)
);

-- Rejects an edge that would close a cycle (SAD §13.2A.3 "no deadlocks").
CREATE FUNCTION task_dependency_acyclic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    WITH RECURSIVE reach(id) AS (
      SELECT NEW.depends_on_task_id
      UNION
      SELECT d.depends_on_task_id FROM task_dependencies d JOIN reach r ON d.task_id = r.id WHERE d.tenant_id = NEW.tenant_id
    ) SELECT 1 FROM reach WHERE id = NEW.task_id
  ) THEN
    RAISE EXCEPTION 'task dependency would create a cycle' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER task_dependencies_acyclic BEFORE INSERT ON task_dependencies FOR EACH ROW EXECUTE FUNCTION task_dependency_acyclic();

-- ------------------------------------------------------------------ capability requests (CAP-001..011)
CREATE TABLE capability_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  requester_project_id uuid NOT NULL,
  consumer_application_id uuid NOT NULL,
  provider_application_id uuid NOT NULL,
  provider_project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  requested_outcome text NOT NULL CHECK (length(requested_outcome) BETWEEN 1 AND 5000),
  acceptance_criteria jsonb NOT NULL CHECK (jsonb_typeof(acceptance_criteria) = 'array' AND jsonb_array_length(acceptance_criteria) >= 1),
  inspected_version_ids uuid[] NOT NULL DEFAULT '{}',
  gap_evidence text NOT NULL CHECK (length(gap_evidence) BETWEEN 1 AND 2000),
  target_environment text NOT NULL CHECK (target_environment IN ('development','staging','production')),
  data_classification text NOT NULL CHECK (data_classification IN ('public','internal','confidential','restricted')),
  priority integer NOT NULL CHECK (priority BETWEEN 1 AND 4),
  state text NOT NULL DEFAULT 'submitted' CHECK (state IN ('draft','submitted','triage','needs_clarification','accepted','rejected',
    'provider_in_progress','provider_review','published','consumer_integration','verified_closed','cancelled','expired')),
  provider_task_id uuid,
  delivered_version_id uuid,
  alternative_version_id uuid,
  escalated_at timestamptz,
  requested_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK (consumer_application_id <> provider_application_id),
  FOREIGN KEY (tenant_id, company_id, requester_project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, provider_project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, consumer_application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, provider_application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, provider_task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, provider_application_id, delivered_version_id) REFERENCES interface_versions (tenant_id, application_id, id)
);
CREATE TRIGGER capability_requests_versioned BEFORE UPDATE ON capability_requests FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- Capability request state machine in the database (SAD §9.4); "published" is never "closed".
CREATE FUNCTION capability_state_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.state || '>' || NEW.state;
BEGIN
  IF NEW.state = OLD.state THEN RETURN NEW; END IF;
  IF pair NOT IN ('draft>submitted','submitted>triage','triage>needs_clarification','needs_clarification>triage',
                  'triage>rejected','triage>accepted','accepted>provider_in_progress','provider_in_progress>provider_review',
                  'provider_review>provider_in_progress','provider_review>published','published>consumer_integration',
                  'consumer_integration>published','consumer_integration>verified_closed',
                  'submitted>cancelled','triage>cancelled','needs_clarification>cancelled','accepted>cancelled',
                  'provider_in_progress>cancelled','submitted>expired','triage>expired','needs_clarification>expired') THEN
    RAISE EXCEPTION 'illegal capability request transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capability_requests_state BEFORE UPDATE OF state ON capability_requests FOR EACH ROW EXECUTE FUNCTION capability_state_guard();

CREATE TABLE capability_request_links (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  request_id uuid NOT NULL,
  blocked_task_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, request_id, blocked_task_id),
  FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES capability_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, blocked_task_id) REFERENCES tasks (tenant_id, company_id, id)
);

-- Immutable history of every decision on a request (CAP-004, CAP-010).
CREATE TABLE capability_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  request_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('submitted','triage','accepted','rejected','needs_clarification','clarified','alternative_proposed',
    'provider_started','provider_review','provider_rework','published','consumer_integration','consumer_failed','verified_closed','cancelled','escalated','contract_changed')),
  actor_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  from_state text NOT NULL,
  to_state text NOT NULL,
  evidence_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES capability_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, evidence_id) REFERENCES evidence_records (tenant_id, company_id, id)
);
CREATE TRIGGER capability_decisions_immutable BEFORE UPDATE OR DELETE ON capability_decisions FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS + grants
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['access_grants','service_credentials','change_proposals','task_dependencies',
                           'capability_requests','capability_request_links','capability_decisions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;
REVOKE ALL ON access_grants, service_credentials, change_proposals, task_dependencies, capability_requests,
  capability_request_links, capability_decisions FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (status, decided_by, decided_at, decision_reason, expires_at) ON access_grants TO app_runtime;
GRANT SELECT, INSERT, UPDATE (revoked_at) ON service_credentials TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, decided_by, decided_at, decision_reason, published_version_id) ON change_proposals TO app_runtime;
GRANT SELECT, INSERT ON task_dependencies, capability_request_links, capability_decisions TO app_runtime;
GRANT SELECT, INSERT, UPDATE (state, provider_task_id, delivered_version_id, alternative_version_id, escalated_at) ON capability_requests TO app_runtime;

-- Widened evidence subjects for grants and proposals.
ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_subject_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_subject_type_check
  CHECK (subject_type IN ('interface_version','dependency_edge','repository','task','run','capability_request','design_concept','pull_request','access_grant','change_proposal')) NOT VALID;

-- Service-token issuance runs before any member context (client-credentials flow): narrow definer.
CREATE POLICY service_credentials_definer ON service_credentials FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'service-token');
CREATE POLICY access_grants_definer ON access_grants FOR SELECT TO aicos_owner USING (current_setting('app.definer', true) = 'service-token');
CREATE FUNCTION auth.service_grants(p_client_id text, p_secret_sha256 text)
  RETURNS TABLE (tenant_id uuid, application_id uuid, environment text, grant_id uuid, interface_id uuid, operations text[], expires_at timestamptz)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'service-token', true);
  RETURN QUERY
    SELECT c.tenant_id, c.application_id, c.environment, g.id, g.interface_id, g.operations, g.expires_at
    FROM public.service_credentials c
    JOIN public.access_grants g ON g.consumer_application_id = c.application_id AND g.tenant_id = c.tenant_id
     AND g.environment = c.environment AND g.status = 'approved' AND g.expires_at > now()
    WHERE c.client_id = p_client_id AND c.secret_sha256 = p_secret_sha256 AND c.revoked_at IS NULL;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.service_grants(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.service_grants(text, text) TO app_runtime;
`.execute(db);
}
