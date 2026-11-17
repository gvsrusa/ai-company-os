import { sql, type Kysely } from 'kysely';

/**
 * Capability portfolio management (PRD CAP-012..015, LIF-008; ADR-0039).
 *
 * - pg_trgm in a private `extensions` schema (trusted extension in PostgreSQL 17, created by the
 *   migration owner; PUBLIC has no USAGE, only app_runtime) for duplicate and reuse detection.
 * - capability_requests: provider-side scheduling (provider_priority, scheduled_for,
 *   capacity_note) and provider-side consolidation (consolidated_into_id): a consolidated request
 *   shares the primary's provider task and delivery, keeps its own blocked tasks, consumer
 *   verification and grants. No chains, no self-reference, primary in the same provider app.
 * - capability_decisions: append-only `scheduled` and `consolidated` decisions with their values.
 * - interface_versions: lifecycle active → deprecated → retired (forward only), deprecated_at,
 *   sunset_date, replacement_version_id (same interface), retired_at, lifecycle_version. Contract
 *   columns stay immutable (ADR-0022); only lifecycle columns change.
 * - consumer_migrations: one row per active consumer edge of a deprecated version.
 * - Retired versions refuse new dependency edges; an interface whose every version is retired
 *   refuses new or newly approved access grants.
 * - change_proposals: migration plan approval (by someone other than the proposer).
 * - reuse_proposals (+ cited requests): consolidation proposals approved through
 *   `architecture.reuse` (ADR-0033).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ trigram similarity
CREATE SCHEMA IF NOT EXISTS extensions;
REVOKE ALL ON SCHEMA extensions FROM PUBLIC;
GRANT USAGE ON SCHEMA extensions TO app_runtime;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA extensions;

-- Adding foreign keys validates existing rows as the owner: lift FORCE for the duration.
ALTER TABLE capability_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_decisions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE interface_versions NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ scheduling + consolidation
ALTER TABLE capability_requests
  ADD COLUMN provider_priority integer CHECK (provider_priority BETWEEN 1 AND 4),
  ADD COLUMN scheduled_for date,
  ADD COLUMN capacity_note text CHECK (length(capacity_note) BETWEEN 1 AND 2000),
  ADD COLUMN consolidated_into_id uuid,
  ADD CONSTRAINT capability_requests_consolidated_fk FOREIGN KEY (tenant_id, company_id, consolidated_into_id)
    REFERENCES capability_requests (tenant_id, company_id, id),
  ADD CONSTRAINT capability_requests_not_self_consolidated CHECK (consolidated_into_id <> id);
CREATE INDEX capability_requests_consolidated_idx ON capability_requests (tenant_id, consolidated_into_id)
  WHERE consolidated_into_id IS NOT NULL;
CREATE INDEX capability_requests_provider_idx ON capability_requests (tenant_id, provider_application_id, state);

-- Consolidation is set once, onto a primary of the same provider application that is not itself
-- consolidated and carries no consolidated requests of its own.
CREATE FUNCTION capability_consolidation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record;
BEGIN
  IF NEW.consolidated_into_id IS NOT DISTINCT FROM OLD.consolidated_into_id THEN RETURN NEW; END IF;
  IF OLD.consolidated_into_id IS NOT NULL THEN
    RAISE EXCEPTION 'a consolidated request stays consolidated' USING ERRCODE = 'check_violation';
  END IF;
  SELECT provider_application_id, consolidated_into_id INTO p FROM capability_requests
   WHERE id = NEW.consolidated_into_id AND tenant_id = NEW.tenant_id;
  IF p.provider_application_id IS DISTINCT FROM NEW.provider_application_id OR p.consolidated_into_id IS NOT NULL
     OR EXISTS (SELECT 1 FROM capability_requests c WHERE c.tenant_id = NEW.tenant_id AND c.consolidated_into_id = NEW.id) THEN
    RAISE EXCEPTION 'requests consolidate into an unconsolidated primary of the same provider application'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER capability_requests_consolidation BEFORE UPDATE OF consolidated_into_id ON capability_requests
  FOR EACH ROW EXECUTE FUNCTION capability_consolidation_guard();
GRANT UPDATE (provider_priority, scheduled_for, capacity_note, consolidated_into_id) ON capability_requests TO app_runtime;

ALTER TABLE capability_decisions DROP CONSTRAINT capability_decisions_kind_check;
ALTER TABLE capability_decisions
  ADD CONSTRAINT capability_decisions_kind_check CHECK (kind IN ('submitted','triage','accepted','rejected',
    'needs_clarification','clarified','alternative_proposed','provider_started','provider_review','provider_rework',
    'published','consumer_integration','consumer_failed','verified_closed','cancelled','escalated','contract_changed',
    'scheduled','consolidated')),
  ADD COLUMN provider_priority integer CHECK (provider_priority BETWEEN 1 AND 4),
  ADD COLUMN scheduled_for date,
  ADD COLUMN capacity_note text CHECK (length(capacity_note) BETWEEN 1 AND 2000),
  ADD COLUMN related_request_id uuid,
  ADD CONSTRAINT capability_decisions_related_fk FOREIGN KEY (tenant_id, company_id, related_request_id)
    REFERENCES capability_requests (tenant_id, company_id, id),
  ADD CONSTRAINT capability_decisions_scheduled_shape CHECK (
    (kind = 'scheduled') = (provider_priority IS NOT NULL)
    AND (kind = 'scheduled' OR (scheduled_for IS NULL AND capacity_note IS NULL))),
  ADD CONSTRAINT capability_decisions_consolidated_shape CHECK ((kind = 'consolidated') = (related_request_id IS NOT NULL));

-- ------------------------------------------------------------------ interface version lifecycle
ALTER TABLE interface_versions
  ADD COLUMN lifecycle text NOT NULL DEFAULT 'active' CHECK (lifecycle IN ('active','deprecated','retired')),
  ADD COLUMN deprecated_at timestamptz,
  ADD COLUMN sunset_date date,
  ADD COLUMN replacement_version_id uuid,
  ADD COLUMN retired_at timestamptz,
  ADD COLUMN lifecycle_version integer NOT NULL DEFAULT 1 CHECK (lifecycle_version > 0),
  ADD CONSTRAINT interface_versions_interface_id_uniq UNIQUE (tenant_id, interface_id, id),
  ADD CONSTRAINT interface_versions_lifecycle_shape CHECK (
    (lifecycle = 'active') = (deprecated_at IS NULL)
    AND (deprecated_at IS NULL) = (sunset_date IS NULL)
    AND (lifecycle = 'retired') = (retired_at IS NOT NULL)
    AND (lifecycle <> 'active' OR replacement_version_id IS NULL)),
  ADD CONSTRAINT interface_versions_not_own_replacement CHECK (replacement_version_id <> id);
ALTER TABLE interface_versions ADD CONSTRAINT interface_versions_replacement_fk
  FOREIGN KEY (tenant_id, interface_id, replacement_version_id) REFERENCES interface_versions (tenant_id, interface_id, id);

-- Contract snapshots stay immutable (ADR-0022); the lifecycle moves forward only.
DROP TRIGGER interface_versions_immutable ON interface_versions;
CREATE FUNCTION interface_version_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_lifecycle constant text[] := ARRAY['lifecycle','deprecated_at','sunset_date','replacement_version_id','retired_at','lifecycle_version'];
  v_order constant text[] := ARRAY['active','deprecated','retired'];
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'interface_versions rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF (to_jsonb(NEW) - v_lifecycle) IS DISTINCT FROM (to_jsonb(OLD) - v_lifecycle) THEN
    RAISE EXCEPTION 'interface_versions rows are immutable' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.lifecycle = 'retired' THEN
    RAISE EXCEPTION 'a retired interface version cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF array_position(v_order, NEW.lifecycle) <> array_position(v_order, OLD.lifecycle) + 1
     AND NOT (NEW.lifecycle = OLD.lifecycle AND OLD.lifecycle = 'deprecated') THEN
    RAISE EXCEPTION 'illegal interface version lifecycle transition % > %', OLD.lifecycle, NEW.lifecycle
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.lifecycle = 'retired' AND (NEW.deprecated_at, NEW.sunset_date, NEW.replacement_version_id)
     IS DISTINCT FROM (OLD.deprecated_at, OLD.sunset_date, OLD.replacement_version_id) THEN
    RAISE EXCEPTION 'retirement keeps the deprecation record' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.replacement_version_id IS NOT NULL AND EXISTS (SELECT 1 FROM interface_versions r
       WHERE r.id = NEW.replacement_version_id AND r.tenant_id = NEW.tenant_id AND r.lifecycle <> 'active') THEN
    RAISE EXCEPTION 'the replacement must be an active version' USING ERRCODE = 'check_violation';
  END IF;
  NEW.lifecycle_version := OLD.lifecycle_version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER interface_versions_guard BEFORE UPDATE OR DELETE ON interface_versions
  FOR EACH ROW EXECUTE FUNCTION interface_version_guard();
GRANT UPDATE (lifecycle, deprecated_at, sunset_date, replacement_version_id, retired_at) ON interface_versions TO app_runtime;

-- Retired versions refuse new consumers (CAP-015).
CREATE FUNCTION dependency_edge_version_live() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM interface_versions v WHERE v.id = NEW.interface_version_id
               AND v.tenant_id = NEW.tenant_id AND v.lifecycle = 'retired') THEN
    RAISE EXCEPTION 'interface version % is retired', NEW.interface_version_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER dependency_edges_version_live BEFORE INSERT ON dependency_edges
  FOR EACH ROW EXECUTE FUNCTION dependency_edge_version_live();

CREATE FUNCTION access_grant_interface_live() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.status <> 'approved' OR OLD.status = 'approved') THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM interface_versions v WHERE v.interface_id = NEW.interface_id
                   AND v.tenant_id = NEW.tenant_id AND v.lifecycle <> 'retired') THEN
    RAISE EXCEPTION 'interface % has no unretired version', NEW.interface_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER access_grants_interface_live BEFORE INSERT OR UPDATE OF status ON access_grants
  FOR EACH ROW EXECUTE FUNCTION access_grant_interface_live();

-- ------------------------------------------------------------------ consumer migrations
CREATE TABLE consumer_migrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  interface_version_id uuid NOT NULL,
  edge_id uuid NOT NULL,
  consumer_application_id uuid NOT NULL,
  owning_project_id uuid NOT NULL,
  migration_task_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','migrated','exception')),
  status_reason text CHECK (length(status_reason) BETWEEN 1 AND 2000),
  exception_approval_id uuid,
  migrated_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, interface_version_id, edge_id),
  CHECK ((status = 'migrated') = (migrated_at IS NOT NULL)),
  CHECK ((status = 'exception') = (exception_approval_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, interface_version_id) REFERENCES interface_versions (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, edge_id) REFERENCES dependency_edges (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, consumer_application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, owning_project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, migration_task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, exception_approval_id) REFERENCES approval_requests (tenant_id, company_id, id)
);
CREATE INDEX consumer_migrations_version_idx ON consumer_migrations (tenant_id, interface_version_id);

-- pending → in_progress → migrated; pending|in_progress → exception; migrated and exception are final.
CREATE FUNCTION consumer_migration_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.interface_version_id, NEW.edge_id, NEW.consumer_application_id,
      NEW.owning_project_id, NEW.migration_task_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.interface_version_id, OLD.edge_id,
      OLD.consumer_application_id, OLD.owning_project_id, OLD.migration_task_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a consumer migration keeps its version, edge and task' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('pending>in_progress','pending>migrated','in_progress>migrated',
                                               'pending>exception','in_progress>exception') THEN
    RAISE EXCEPTION 'illegal consumer migration transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER consumer_migrations_guard BEFORE UPDATE ON consumer_migrations
  FOR EACH ROW EXECUTE FUNCTION consumer_migration_guard();
CREATE TRIGGER consumer_migrations_no_delete BEFORE DELETE ON consumer_migrations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ migration plan approval (LIF-008)
ALTER TABLE change_proposals
  ADD COLUMN plan_approved_by uuid,
  ADD COLUMN plan_approved_at timestamptz,
  ADD COLUMN plan_approval_reason text CHECK (length(plan_approval_reason) BETWEEN 1 AND 2000),
  ADD CONSTRAINT change_proposals_plan_shape CHECK (
    (plan_approved_by IS NULL) = (plan_approved_at IS NULL)
    AND (plan_approved_by IS NULL) = (plan_approval_reason IS NULL)),
  ADD CONSTRAINT change_proposals_plan_not_proposer CHECK (plan_approved_by IS NULL OR plan_approved_by <> proposed_by);
GRANT UPDATE (plan_approved_by, plan_approved_at, plan_approval_reason) ON change_proposals TO app_runtime;

-- ------------------------------------------------------------------ reuse proposals (CAP-014)
CREATE TABLE reuse_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  rationale text NOT NULL CHECK (length(rationale) BETWEEN 1 AND 5000),
  proposed_owner_project_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','accepted')),
  approval_request_id uuid,
  proposed_by uuid NOT NULL,
  accepted_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((status = 'accepted') = (accepted_at IS NOT NULL)),
  CHECK (status = 'proposed' OR approval_request_id IS NOT NULL),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, proposed_owner_project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, approval_request_id) REFERENCES approval_requests (tenant_id, company_id, id)
);
CREATE INDEX reuse_proposals_company_idx ON reuse_proposals (tenant_id, company_id, created_at DESC);
CREATE TRIGGER reuse_proposals_versioned BEFORE UPDATE ON reuse_proposals FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();
CREATE FUNCTION reuse_proposal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.rationale, NEW.proposed_owner_project_id, NEW.proposed_by)
     IS DISTINCT FROM (OLD.company_id, OLD.rationale, OLD.proposed_owner_project_id, OLD.proposed_by)
     OR OLD.status = 'accepted' THEN
    RAISE EXCEPTION 'a reuse proposal keeps what it proposes; an accepted proposal is final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reuse_proposals_guard BEFORE UPDATE ON reuse_proposals FOR EACH ROW EXECUTE FUNCTION reuse_proposal_guard();
CREATE TRIGGER reuse_proposals_no_delete BEFORE DELETE ON reuse_proposals FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE reuse_proposal_requests (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, proposal_id, request_id),
  FOREIGN KEY (tenant_id, company_id, proposal_id) REFERENCES reuse_proposals (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES capability_requests (tenant_id, company_id, id)
);
CREATE TRIGGER reuse_proposal_requests_immutable BEFORE UPDATE OR DELETE ON reuse_proposal_requests
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS + grants
ALTER TABLE capability_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_decisions FORCE ROW LEVEL SECURITY;
ALTER TABLE interface_versions FORCE ROW LEVEL SECURITY;
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['consumer_migrations','reuse_proposals','reuse_proposal_requests'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;
REVOKE ALL ON consumer_migrations, reuse_proposals, reuse_proposal_requests FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (status, status_reason, exception_approval_id, migrated_at) ON consumer_migrations TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, approval_request_id, accepted_at) ON reuse_proposals TO app_runtime;
GRANT SELECT, INSERT ON reuse_proposal_requests TO app_runtime;
`.execute(db);
}
