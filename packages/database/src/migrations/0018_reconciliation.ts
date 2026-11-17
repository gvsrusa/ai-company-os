import { sql, type Kysely } from 'kysely';

/**
 * Scheduled reconciliation and drift detection (PRD INT-011, LIF-010, NFR-014). ADR-0037.
 *
 * - repositories: a second provider, `local_git` (read-only adapter over the git CLI, confined to
 *   the deployment's LOCAL_GIT_ROOT, off in production unless enabled).
 * - interfaces: where the contract lives in source (`source_repository_id`, `source_path`), so
 *   reconciliation can compare the file at the default branch head with the latest published
 *   version. Both or neither; the repository must be in the interface's company.
 * - reconciliation_schedules: one per company, interval >= 15 minutes, enabled flag, and the
 *   scheduler's lease (next_run_at, claim_token, claimed_until). Changing the interval or the
 *   enabled flag bumps the version (If-Match); the scheduler's bookkeeping does not.
 *   auth.claim_reconciliation_schedules is the only cross-tenant read: it leases due schedules
 *   (FOR UPDATE SKIP LOCKED) and returns ids; each run then acts as the tenant's service principal
 *   under RLS.
 * - reconciliation_runs: one immutable row per run (trigger, actor, counts, failures).
 * - drift_findings: explicit discrepancies (`api_spec_drift`, `stale_repository`,
 *   `stale_dependency`, `consumer_missing_version`). Detection never rewrites catalog data. One
 *   open finding per (kind, subject); a finding a person resolved keeps its fingerprint so the
 *   same discrepancy is not raised again. Resolution is terminal.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ local git repositories
ALTER TABLE repositories NO FORCE ROW LEVEL SECURITY;
ALTER TABLE repositories DROP CONSTRAINT repositories_provider_check;
ALTER TABLE repositories ADD CONSTRAINT repositories_provider_check
  CHECK (provider IN ('github','local_git'));
ALTER TABLE repositories DROP CONSTRAINT repositories_source_system_check;
ALTER TABLE repositories ADD CONSTRAINT repositories_source_system_check
  CHECK (source_system IN ('manual','github','local_git'));
ALTER TABLE repositories ADD CONSTRAINT repositories_local_git_source
  CHECK ((provider = 'local_git') = (source_uri LIKE 'file:///%'));
ALTER TABLE repositories ADD CONSTRAINT repositories_local_git_no_connection
  CHECK (provider = 'github' OR connection_id IS NULL);
ALTER TABLE repositories FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ interface source location
ALTER TABLE interfaces NO FORCE ROW LEVEL SECURITY;
ALTER TABLE interfaces
  ADD COLUMN source_repository_id uuid,
  ADD COLUMN source_path text CHECK (
    length(source_path) BETWEEN 1 AND 300
    AND source_path ~ '^[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]*(/[A-Za-z0-9_@+=,~][A-Za-z0-9._@+=,~-]*)*$'
    AND source_path !~ '(^|/)\\.\\.?(/|$)'),
  ADD CONSTRAINT interfaces_source_pair CHECK ((source_repository_id IS NULL) = (source_path IS NULL));
-- NOT VALID: the column is new (all NULL), so there is nothing to validate; new rows ARE checked.
-- (A validating scan of repositories would run under its FORCE RLS.)
ALTER TABLE interfaces ADD CONSTRAINT interfaces_source_repository_fk
  FOREIGN KEY (tenant_id, company_id, source_repository_id) REFERENCES repositories (tenant_id, company_id, id) NOT VALID;
ALTER TABLE interfaces FORCE ROW LEVEL SECURITY;
GRANT UPDATE (source_repository_id, source_path) ON interfaces TO app_runtime;

-- ------------------------------------------------------------------ schedules
CREATE TABLE reconciliation_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  interval_minutes integer NOT NULL CHECK (interval_minutes BETWEEN 15 AND 10080),
  enabled boolean NOT NULL,
  next_run_at timestamptz NOT NULL DEFAULT now(),
  last_run_at timestamptz,
  claim_token uuid,
  claimed_until timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK ((claim_token IS NULL) = (claimed_until IS NULL))
);
CREATE INDEX reconciliation_schedules_due_idx ON reconciliation_schedules (next_run_at) WHERE enabled;

-- Scope is immutable; only a change of interval or enabled flag is a new version (If-Match), so
-- the scheduler's lease bookkeeping never invalidates a person's ETag.
CREATE FUNCTION reconciliation_schedule_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a reconciliation schedule keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.interval_minutes, NEW.enabled) IS DISTINCT FROM (OLD.interval_minutes, OLD.enabled) THEN
    NEW.version := OLD.version + 1;
    NEW.updated_at := now();
  ELSE
    NEW.version := OLD.version;
    NEW.updated_by := OLD.updated_by;
    NEW.updated_at := OLD.updated_at;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER reconciliation_schedules_guard BEFORE UPDATE ON reconciliation_schedules
  FOR EACH ROW EXECUTE FUNCTION reconciliation_schedule_guard();
CREATE TRIGGER reconciliation_schedules_no_delete BEFORE DELETE ON reconciliation_schedules
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ runs
CREATE TABLE reconciliation_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  schedule_id uuid,
  trigger text NOT NULL CHECK (trigger IN ('schedule','manual')),
  actor_type text NOT NULL CHECK (actor_type IN ('human','service')),
  actor_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('succeeded','completed_with_failures')),
  counts jsonb NOT NULL CHECK (jsonb_typeof(counts) = 'object' AND octet_length(counts::text) <= 4096),
  failures jsonb NOT NULL CHECK (jsonb_typeof(failures) = 'array' AND jsonb_array_length(failures) <= 200
                                 AND octet_length(failures::text) <= 131072),
  started_at timestamptz NOT NULL,
  finished_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, schedule_id) REFERENCES reconciliation_schedules (tenant_id, company_id, id),
  CHECK ((trigger = 'schedule') = (schedule_id IS NOT NULL)),
  CHECK ((trigger = 'schedule') = (actor_type = 'service')),
  CHECK (finished_at >= started_at),
  CHECK ((status = 'succeeded') = (jsonb_array_length(failures) = 0))
);
CREATE INDEX reconciliation_runs_company_idx ON reconciliation_runs (tenant_id, company_id, finished_at DESC);
CREATE TRIGGER reconciliation_runs_immutable BEFORE UPDATE OR DELETE ON reconciliation_runs
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ drift findings
CREATE TABLE drift_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('api_spec_drift','stale_repository','stale_dependency','consumer_missing_version')),
  subject_type text NOT NULL CHECK (subject_type IN ('interface','repository','dependency_edge','access_grant')),
  subject_id uuid NOT NULL,
  fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
  details jsonb NOT NULL CHECK (jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 8192),
  detected_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  detected_by uuid NOT NULL,
  resolved_at timestamptz,
  resolved_by uuid,
  resolution text CHECK (resolution IN ('resolved','no_longer_detected')),
  resolution_reason text CHECK (length(resolution_reason) BETWEEN 1 AND 1000),
  -- A person's acknowledgement covers one episode: set when the subject is next seen clean.
  acknowledgement_lapsed_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  CHECK ((kind, subject_type) IN (('api_spec_drift','interface'), ('stale_repository','repository'),
                                  ('stale_dependency','dependency_edge'), ('consumer_missing_version','access_grant'))),
  CHECK ((resolved_at IS NULL) = (resolved_by IS NULL)
         AND (resolved_at IS NULL) = (resolution IS NULL)
         AND (resolved_at IS NULL) = (resolution_reason IS NULL)),
  CHECK (last_seen_at >= detected_at),
  CHECK (acknowledgement_lapsed_at IS NULL OR resolution = 'resolved')
);
-- One open finding per discrepancy subject. A discrepancy a person resolved (same fingerprint)
-- is not raised again while that episode lasts; once the subject is seen clean the
-- acknowledgement lapses, and a recurrence (or one that went away by itself) is raised again.
CREATE UNIQUE INDEX drift_findings_open_idx ON drift_findings (tenant_id, company_id, kind, subject_id)
  WHERE resolved_at IS NULL;
CREATE UNIQUE INDEX drift_findings_fingerprint_idx ON drift_findings (tenant_id, company_id, kind, subject_id, fingerprint)
  WHERE resolution IS DISTINCT FROM 'no_longer_detected' AND acknowledgement_lapsed_at IS NULL;
CREATE INDEX drift_findings_company_idx ON drift_findings (tenant_id, company_id, detected_at DESC);

CREATE FUNCTION drift_finding_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.kind, NEW.subject_type, NEW.subject_id, NEW.fingerprint,
      NEW.detected_at, NEW.detected_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.kind, OLD.subject_type, OLD.subject_id, OLD.fingerprint,
      OLD.detected_at, OLD.detected_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a drift finding keeps its subject and detection' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.resolved_at IS NOT NULL THEN
    -- The only change to a resolved finding: its acknowledgement lapses, once.
    IF OLD.resolution = 'resolved' AND OLD.acknowledgement_lapsed_at IS NULL
       AND NEW.acknowledgement_lapsed_at IS NOT NULL
       AND (NEW.details, NEW.last_seen_at, NEW.resolved_at, NEW.resolved_by, NEW.resolution, NEW.resolution_reason)
           IS NOT DISTINCT FROM (OLD.details, OLD.last_seen_at, OLD.resolved_at, OLD.resolved_by, OLD.resolution, OLD.resolution_reason) THEN
      NEW.version := OLD.version;
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'a resolved drift finding cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.acknowledgement_lapsed_at IS NOT NULL THEN
    RAISE EXCEPTION 'only a resolved finding''s acknowledgement can lapse' USING ERRCODE = 'check_violation';
  END IF;
  -- Only resolution is a new version (If-Match); a run seeing the finding again is not.
  NEW.version := CASE WHEN NEW.resolved_at IS DISTINCT FROM OLD.resolved_at THEN OLD.version + 1 ELSE OLD.version END;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER drift_findings_guard BEFORE UPDATE ON drift_findings FOR EACH ROW EXECUTE FUNCTION drift_finding_guard();
CREATE TRIGGER drift_findings_no_delete BEFORE DELETE ON drift_findings FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ cross-tenant claim
-- Leases due, enabled schedules for one scheduler pass; returns only ids. Each schedule is then
-- run by its tenant's service principal under RLS, re-checking the claim token.
CREATE POLICY reconciliation_schedules_claim_read ON reconciliation_schedules FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'reconciliation-claim');
CREATE POLICY reconciliation_schedules_claim ON reconciliation_schedules FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'reconciliation-claim' AND enabled)
  WITH CHECK (current_setting('app.definer', true) = 'reconciliation-claim' AND enabled);
CREATE FUNCTION auth.claim_reconciliation_schedules(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, company_id uuid, schedule_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 20 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 60 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 20 schedules for 60 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'reconciliation-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT s.id FROM public.reconciliation_schedules s
       WHERE s.enabled AND s.next_run_at <= now()
         AND (s.claimed_until IS NULL OR s.claimed_until < now())
       ORDER BY s.next_run_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.reconciliation_schedules s
       SET claim_token = v_token, claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE s.id = due.id
    RETURNING s.tenant_id, s.company_id, s.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;

-- ------------------------------------------------------------------ RLS
ALTER TABLE reconciliation_schedules ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_schedules FORCE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE drift_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE drift_findings FORCE ROW LEVEL SECURITY;
CREATE POLICY reconciliation_schedules_runtime ON reconciliation_schedules FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY reconciliation_runs_runtime ON reconciliation_runs FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND actor_id = auth.current_user_id() AND actor_type = (SELECT auth.current_user_kind()));
-- Detection and resolution name the actor in context; lapsing an acknowledgement (the only change
-- to a resolved row, enforced by the guard) keeps the original resolver.
CREATE POLICY drift_findings_read ON drift_findings FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY drift_findings_insert ON drift_findings FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND detected_by = auth.current_user_id() AND resolved_by IS NULL);
CREATE POLICY drift_findings_update ON drift_findings FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (resolved_by IS NULL OR resolved_by = auth.current_user_id()
                   OR acknowledgement_lapsed_at IS NOT NULL));

REVOKE ALL ON reconciliation_schedules, reconciliation_runs, drift_findings FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (interval_minutes, enabled, updated_by, next_run_at, last_run_at, claim_token, claimed_until)
  ON reconciliation_schedules TO app_runtime;
GRANT SELECT, INSERT ON reconciliation_runs TO app_runtime;
GRANT SELECT, INSERT, UPDATE (details, last_seen_at, resolved_at, resolved_by, resolution, resolution_reason,
  acknowledgement_lapsed_at) ON drift_findings TO app_runtime;

REVOKE ALL ON FUNCTION auth.claim_reconciliation_schedules(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_reconciliation_schedules(integer, integer) TO app_runtime;

-- ------------------------------------------------------------------ restricted knowledge count
-- The service principal cannot read restricted knowledge (owners/admins only, ADR-0031), so a
-- scheduled run cannot mark it stale. This reports how many such current API-spec items an
-- interface has, to the service principal only (a count, never content), so the run can say so.
CREATE POLICY knowledge_items_restricted_count ON knowledge_items FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'restricted-count');
CREATE POLICY interface_versions_restricted_count ON interface_versions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'restricted-count');
CREATE FUNCTION auth.restricted_api_spec_knowledge(p_interface uuid) RETURNS integer
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v integer;
BEGIN
  IF NOT coalesce(auth.is_active_member(), false) OR auth.current_user_kind() IS DISTINCT FROM 'service' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('app.definer', 'restricted-count', true);
  SELECT count(*)::int INTO v FROM public.knowledge_items k
   WHERE k.tenant_id = auth.current_tenant_id() AND k.source_type = 'api_spec' AND k.status = 'current'
     AND k.classification = 'restricted'
     AND k.origin_interface_version_id IN (
       SELECT iv.id FROM public.interface_versions iv
        WHERE iv.tenant_id = auth.current_tenant_id() AND iv.interface_id = p_interface);
  PERFORM set_config('app.definer', '', true);
  RETURN v;
END $$;
REVOKE ALL ON FUNCTION auth.restricted_api_spec_knowledge(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.restricted_api_spec_knowledge(uuid) TO app_runtime;

-- ------------------------------------------------------------------ application lifecycle
-- Forward only: planned → development → live → deprecated → retired; retired is terminal.
CREATE FUNCTION application_lifecycle_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_order constant text[] := ARRAY['planned','development','live','deprecated','retired'];
BEGIN
  IF NEW.lifecycle_state = OLD.lifecycle_state THEN RETURN NEW; END IF;
  IF OLD.lifecycle_state = 'retired'
     OR array_position(v_order, NEW.lifecycle_state) < array_position(v_order, OLD.lifecycle_state) THEN
    RAISE EXCEPTION 'illegal application lifecycle transition % > %', OLD.lifecycle_state, NEW.lifecycle_state
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER applications_lifecycle_guard BEFORE UPDATE OF lifecycle_state ON applications
  FOR EACH ROW EXECUTE FUNCTION application_lifecycle_guard();
`.execute(db);
}
