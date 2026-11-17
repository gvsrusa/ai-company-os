import { sql, type Kysely } from 'kysely';

/**
 * Operational signals, remediation change records, service ownership and policy attestations
 * (PRD OPS-004, OPS-005, OPS-006). ADR-0041.
 *
 * - operations_settings: per company, the severity at or above which a new signal creates a
 *   remediation task (default `high` when no row exists).
 * - signal_sources: a signed webhook endpoint per source, its HMAC secret held as a
 *   tenant-namespaced reference (ADR-0028). auth.signal_source_target is the only
 *   unauthenticated read (flag-gated definer, ADR-0025); everything after verification runs as
 *   the tenant's service principal under RLS (ADR-0036).
 * - signals: incidents, alerts, vulnerabilities and test failures. Deduplicated per source (or
 *   per repository for Dependabot, per company for the API) on the external id. Title and details
 *   are untrusted text. A signal is linked to the remediation task created for it; the
 *   application may be set once (triage). Closing an incident requires a verified change record
 *   of that incident with at least one evidence record.
 * - change_records: remediation records of a task with a mandatory rollback and verification
 *   plan, draft → approved → implemented → verified | rolled_back (verified → rolled_back). A
 *   high-risk change is approved only by an approved `change.implement` request naming it; a
 *   low/medium one only by someone other than its author. Verification needs evidence. A
 *   rollback may name the rollback deployment that carried it out.
 * - applications.on_call_user_id: the on-call person for the service (an active member).
 * - policy_attestations: immutable owner/admin attestations that a policy was reviewed, valid
 *   until an expiry of at most 366 days.
 * - security_alert_syncs: one immutable row per Dependabot read: synced, not enabled (GitHub
 *   answered 403/404) or failed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ evidence for change records
ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_subject_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_subject_type_check
  CHECK (subject_type IN ('interface_version','dependency_edge','repository','task','run','capability_request','design_concept','pull_request','access_grant','change_proposal','approval_request','change_record')) NOT VALID;
ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_evidence_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_evidence_type_check
  CHECK (evidence_type IN ('contract_snapshot','declaration','contract_test','ci_check','pull_request','run_artifact','approval','consumer_test','provider_test','verification')) NOT VALID;

-- ------------------------------------------------------------------ service ownership (OPS-006)
-- FORCE RLS would hide rows from the owner's foreign-key validation; relaxed for this statement.
ALTER TABLE applications NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE applications ADD COLUMN on_call_user_id uuid,
  ADD CONSTRAINT applications_on_call_fk FOREIGN KEY (tenant_id, on_call_user_id)
    REFERENCES memberships (tenant_id, user_id);
ALTER TABLE applications FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
GRANT UPDATE (on_call_user_id) ON applications TO app_runtime;

-- ------------------------------------------------------------------ settings
CREATE TABLE operations_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  severity_threshold text NOT NULL CHECK (severity_threshold IN ('critical','high','medium','low','info')),
  updated_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE TRIGGER operations_settings_versioned BEFORE UPDATE ON operations_settings
  FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- ------------------------------------------------------------------ signal sources
CREATE TABLE signal_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  secret_ref text NOT NULL CHECK (secret_ref ~ '^env:[A-Z][A-Z0-9_]{2,63}$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  created_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE INDEX signal_sources_company_idx ON signal_sources (tenant_id, company_id, created_at);

CREATE FUNCTION signal_source_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.name, NEW.secret_ref, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.name, OLD.secret_ref, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a signal source keeps its name and secret reference' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'disabled' AND NEW.status <> 'disabled' THEN
    RAISE EXCEPTION 'a disabled signal source stays disabled' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER signal_sources_guard BEFORE UPDATE ON signal_sources
  FOR EACH ROW EXECUTE FUNCTION signal_source_guard();
CREATE TRIGGER signal_sources_no_delete BEFORE DELETE ON signal_sources
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ signals (OPS-004)
CREATE TABLE signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('incident','alert','vulnerability','test_failure')),
  origin text NOT NULL CHECK (origin IN ('api','webhook','github_dependabot')),
  source_id uuid,
  repository_id uuid,
  external_id text CHECK (length(external_id) BETWEEN 1 AND 200),
  severity text NOT NULL CHECK (severity IN ('critical','high','medium','low','info')),
  application_id uuid,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  details text NOT NULL DEFAULT '' CHECK (length(details) <= 10000),
  url text CHECK (length(url) <= 500 AND url ~ '^https?://[^[:space:]]+$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  task_id uuid,
  reported_by uuid NOT NULL,
  closed_at timestamptz,
  closed_by uuid,
  resolution text CHECK (length(resolution) BETWEEN 1 AND 2000),
  closing_change_record_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, source_id) REFERENCES signal_sources (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  CHECK ((origin = 'webhook') = (source_id IS NOT NULL)),
  CHECK (origin <> 'webhook' OR external_id IS NOT NULL),
  CHECK ((origin = 'github_dependabot') = (repository_id IS NOT NULL)),
  CHECK (origin <> 'github_dependabot' OR (external_id IS NOT NULL AND kind = 'vulnerability')),
  CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CHECK ((status = 'closed') = (closed_by IS NOT NULL)),
  CHECK ((status = 'closed') = (resolution IS NOT NULL)),
  CHECK (closed_at IS NULL OR closed_at >= received_at)
);
-- Deduplication on the sender's id: per webhook source, per repository, per company (API).
CREATE UNIQUE INDEX signals_source_dedupe ON signals (tenant_id, source_id, external_id) WHERE origin = 'webhook';
CREATE UNIQUE INDEX signals_repository_dedupe ON signals (tenant_id, repository_id, external_id) WHERE origin = 'github_dependabot';
CREATE UNIQUE INDEX signals_api_dedupe ON signals (tenant_id, company_id, external_id)
  WHERE origin = 'api' AND external_id IS NOT NULL;
CREATE INDEX signals_company_idx ON signals (tenant_id, company_id, status, kind, received_at DESC);
CREATE INDEX signals_task_idx ON signals (tenant_id, task_id) WHERE task_id IS NOT NULL;

-- ------------------------------------------------------------------ change records (OPS-005)
CREATE TABLE change_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  signal_id uuid,
  summary text NOT NULL CHECK (length(summary) BETWEEN 1 AND 2000),
  rollback_plan text NOT NULL CHECK (length(rollback_plan) BETWEEN 1 AND 5000),
  risk text NOT NULL CHECK (risk IN ('low','medium','high')),
  verification_plan text NOT NULL CHECK (length(verification_plan) BETWEEN 1 AND 5000),
  status text NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','approved','implemented','verified','rolled_back')),
  approval_request_id uuid,
  approved_by uuid,
  approved_at timestamptz,
  implemented_by uuid,
  implemented_at timestamptz,
  verified_by uuid,
  verified_at timestamptz,
  rolled_back_by uuid,
  rolled_back_at timestamptz,
  rollback_reason text CHECK (length(rollback_reason) BETWEEN 1 AND 2000),
  rollback_deployment_id uuid,
  created_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, signal_id) REFERENCES signals (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, approval_request_id) REFERENCES approval_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, rollback_deployment_id) REFERENCES deployments (tenant_id, company_id, id),
  CHECK ((status = 'draft') = (approved_at IS NULL)),
  CHECK ((approved_at IS NULL) = (approved_by IS NULL)),
  CHECK ((status IN ('draft','approved')) = (implemented_at IS NULL)),
  CHECK ((implemented_at IS NULL) = (implemented_by IS NULL)),
  CHECK ((verified_at IS NULL) = (verified_by IS NULL)),
  CHECK (status <> 'verified' OR verified_at IS NOT NULL),
  CHECK ((status = 'rolled_back') = (rolled_back_at IS NOT NULL)),
  CHECK ((status = 'rolled_back') = (rolled_back_by IS NOT NULL)),
  CHECK ((status = 'rolled_back') = (rollback_reason IS NOT NULL)),
  CHECK (rollback_deployment_id IS NULL OR status = 'rolled_back'),
  -- High-risk changes leave draft only through an approved change.implement request (OPS-005).
  CHECK (risk <> 'high' OR status = 'draft' OR approval_request_id IS NOT NULL)
);
CREATE INDEX change_records_task_idx ON change_records (tenant_id, task_id, created_at);
CREATE INDEX change_records_signal_idx ON change_records (tenant_id, signal_id) WHERE signal_id IS NOT NULL;
CREATE INDEX change_records_implemented_idx ON change_records (tenant_id, implemented_at)
  WHERE implemented_at IS NOT NULL;

ALTER TABLE signals ADD CONSTRAINT signals_closing_change_fk FOREIGN KEY (tenant_id, company_id, closing_change_record_id)
  REFERENCES change_records (tenant_id, company_id, id);

CREATE FUNCTION change_record_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pair text;
  v_target jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'a change record starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    -- A change record of a signal belongs to that signal's remediation task (when it has one).
    IF NEW.signal_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM signals s WHERE s.id = NEW.signal_id AND s.tenant_id = NEW.tenant_id
           AND (s.task_id IS NULL OR s.task_id = NEW.task_id)) THEN
      RAISE EXCEPTION 'the change record names a signal remediated by another task' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.signal_id, NEW.summary, NEW.rollback_plan,
      NEW.risk, NEW.verification_plan, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.signal_id, OLD.summary,
      OLD.rollback_plan, OLD.risk, OLD.verification_plan, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a change record keeps its task, plans and risk' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = OLD.status THEN
    RAISE EXCEPTION 'a change record changes only by a transition' USING ERRCODE = 'check_violation';
  END IF;
  pair := OLD.status || '>' || NEW.status;
  IF pair NOT IN ('draft>approved','approved>implemented','implemented>verified',
                  'implemented>rolled_back','verified>rolled_back') THEN
    RAISE EXCEPTION 'illegal change record transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  -- Each step names the person in context and keeps what earlier steps recorded.
  IF (NEW.approval_request_id, NEW.approved_by, NEW.approved_at) IS DISTINCT FROM
     (OLD.approval_request_id, OLD.approved_by, OLD.approved_at) AND pair <> 'draft>approved' THEN
    RAISE EXCEPTION 'the approval is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.implemented_by, NEW.implemented_at) IS DISTINCT FROM (OLD.implemented_by, OLD.implemented_at)
     AND pair <> 'approved>implemented' THEN
    RAISE EXCEPTION 'the implementation is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.verified_by, NEW.verified_at) IS DISTINCT FROM (OLD.verified_by, OLD.verified_at)
     AND pair <> 'implemented>verified' THEN
    RAISE EXCEPTION 'the verification is recorded once' USING ERRCODE = 'check_violation';
  END IF;
  IF pair = 'draft>approved' THEN
    IF NEW.approved_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the approver is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.risk = 'high' THEN
      SELECT r.target INTO v_target FROM approval_requests r
       WHERE r.id = NEW.approval_request_id AND r.tenant_id = NEW.tenant_id
         AND r.action = 'change.implement' AND r.status = 'approved';
      IF v_target IS NULL OR v_target->>'changeRecordId' IS DISTINCT FROM NEW.id::text THEN
        RAISE EXCEPTION 'a high-risk change needs an approved change.implement request for it'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF NEW.approval_request_id IS NOT NULL THEN
      RAISE EXCEPTION 'only high-risk changes are approved by request' USING ERRCODE = 'check_violation';
    ELSIF NEW.approved_by = NEW.created_by THEN
      -- Separation of duties: the author never approves their own change.
      RAISE EXCEPTION 'the author of a change record cannot approve it' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF pair = 'approved>implemented' THEN
    IF NEW.implemented_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the implementer is the person in context' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF pair = 'implemented>verified' THEN
    IF NEW.verified_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the verifier is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM evidence_records e WHERE e.tenant_id = NEW.tenant_id
                     AND e.subject_type = 'change_record' AND e.subject_id = NEW.id) THEN
      RAISE EXCEPTION 'verification needs at least one evidence record' USING ERRCODE = 'check_violation';
    END IF;
  ELSE -- rolled back
    IF NEW.rolled_back_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person rolling back is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.rollback_deployment_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM deployments d WHERE d.id = NEW.rollback_deployment_id AND d.tenant_id = NEW.tenant_id
           AND d.rolls_back_deployment_id IS NOT NULL) THEN
      RAISE EXCEPTION 'the deployment named by a rollback must be a rollback deployment' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER change_records_guard BEFORE INSERT OR UPDATE ON change_records
  FOR EACH ROW EXECUTE FUNCTION change_record_guard();
CREATE TRIGGER change_records_no_delete BEFORE DELETE ON change_records
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE FUNCTION signal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.kind, NEW.origin, NEW.source_id, NEW.repository_id,
      NEW.external_id, NEW.severity, NEW.title, NEW.details, NEW.url, NEW.received_at, NEW.reported_by,
      NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.kind, OLD.origin, OLD.source_id,
      OLD.repository_id, OLD.external_id, OLD.severity, OLD.title, OLD.details, OLD.url, OLD.received_at,
      OLD.reported_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a signal keeps what was reported' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'closed' THEN
    RAISE EXCEPTION 'a closed signal cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.application_id IS DISTINCT FROM OLD.application_id AND OLD.application_id IS NOT NULL THEN
    RAISE EXCEPTION 'a signal''s application is set once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.task_id IS DISTINCT FROM OLD.task_id AND OLD.task_id IS NOT NULL THEN
    RAISE EXCEPTION 'a signal''s remediation task is set once' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'closed' THEN
    IF NEW.closed_by IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'the person closing a signal is the person in context' USING ERRCODE = 'check_violation';
    END IF;
    -- A change record named at closing is a verified remediation of this signal with evidence;
    -- an incident closes only with one (OPS-005).
    IF NEW.closing_change_record_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM change_records r WHERE r.id = NEW.closing_change_record_id
           AND r.tenant_id = NEW.tenant_id AND r.signal_id = NEW.id AND r.status = 'verified'
           AND EXISTS (SELECT 1 FROM evidence_records e WHERE e.tenant_id = r.tenant_id
                         AND e.subject_type = 'change_record' AND e.subject_id = r.id)) THEN
      RAISE EXCEPTION 'the closing change record is not a verified remediation of this signal'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.kind = 'incident' AND NEW.closing_change_record_id IS NULL THEN
      RAISE EXCEPTION 'an incident closes only with a verified change record' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.closing_change_record_id IS NOT NULL THEN
    RAISE EXCEPTION 'a closing change record is named only when closing' USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER signals_guard BEFORE UPDATE ON signals FOR EACH ROW EXECUTE FUNCTION signal_guard();
CREATE TRIGGER signals_no_delete BEFORE DELETE ON signals FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ attestations (OPS-006)
CREATE TABLE policy_attestations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  subject text NOT NULL CHECK (subject IN ('approval_policy','execution_policy','access_grants','worker_pools')),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
  attested_by uuid NOT NULL,
  attested_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, attested_by) REFERENCES memberships (tenant_id, user_id),
  CHECK (expires_at > attested_at AND expires_at <= attested_at + interval '366 days')
);
CREATE INDEX policy_attestations_company_idx ON policy_attestations (tenant_id, company_id, subject, expires_at DESC);
CREATE TRIGGER policy_attestations_immutable BEFORE UPDATE OR DELETE ON policy_attestations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ Dependabot reads
CREATE TABLE security_alert_syncs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('synced','not_enabled','failed')),
  open_alerts integer CHECK (open_alerts >= 0),
  recorded integer CHECK (recorded >= 0),
  closed integer CHECK (closed >= 0),
  detail text CHECK (length(detail) BETWEEN 1 AND 1000),
  synced_by uuid NOT NULL,
  synced_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  -- Counts only from a successful read; "not enabled" and failures are never zero alerts.
  CHECK ((outcome = 'synced') = (open_alerts IS NOT NULL)),
  CHECK ((outcome = 'synced') = (recorded IS NOT NULL)),
  CHECK ((outcome = 'synced') = (closed IS NOT NULL)),
  CHECK (outcome = 'synced' OR detail IS NOT NULL)
);
CREATE INDEX security_alert_syncs_repository_idx ON security_alert_syncs (tenant_id, repository_id, synced_at DESC);
CREATE TRIGGER security_alert_syncs_immutable BEFORE UPDATE OR DELETE ON security_alert_syncs
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE operations_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE operations_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE signal_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE signal_sources FORCE ROW LEVEL SECURITY;
ALTER TABLE signals ENABLE ROW LEVEL SECURITY;
ALTER TABLE signals FORCE ROW LEVEL SECURITY;
ALTER TABLE change_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE change_records FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_attestations FORCE ROW LEVEL SECURITY;
ALTER TABLE security_alert_syncs ENABLE ROW LEVEL SECURITY;
ALTER TABLE security_alert_syncs FORCE ROW LEVEL SECURITY;

CREATE POLICY operations_settings_read ON operations_settings FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY operations_settings_insert ON operations_settings FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id());
CREATE POLICY operations_settings_update ON operations_settings FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND updated_by = auth.current_user_id());

CREATE POLICY signal_sources_read ON signal_sources FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY signal_sources_insert ON signal_sources FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY signal_sources_update ON signal_sources FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

CREATE POLICY signals_read ON signals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY signals_insert ON signals FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND reported_by = auth.current_user_id());
CREATE POLICY signals_update ON signals FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

CREATE POLICY change_records_read ON change_records FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY change_records_insert ON change_records FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY change_records_update ON change_records FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));

CREATE POLICY policy_attestations_read ON policy_attestations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY policy_attestations_insert ON policy_attestations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND attested_by = auth.current_user_id());

CREATE POLICY security_alert_syncs_read ON security_alert_syncs FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY security_alert_syncs_insert ON security_alert_syncs FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND synced_by = auth.current_user_id());

REVOKE ALL ON operations_settings, signal_sources, signals, change_records, policy_attestations,
  security_alert_syncs FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (severity_threshold, updated_by) ON operations_settings TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status) ON signal_sources TO app_runtime;
GRANT SELECT, INSERT, UPDATE (application_id, task_id, status, closed_at, closed_by, resolution,
  closing_change_record_id) ON signals TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, approval_request_id, approved_by, approved_at, implemented_by,
  implemented_at, verified_by, verified_at, rolled_back_by, rolled_back_at, rollback_reason,
  rollback_deployment_id) ON change_records TO app_runtime;
-- attested_at is the database clock: it cannot be backdated by the caller.
GRANT SELECT, INSERT (tenant_id, company_id, subject, note, attested_by, expires_at) ON policy_attestations TO app_runtime;
GRANT SELECT, INSERT ON security_alert_syncs TO app_runtime;

-- ------------------------------------------------------------------ webhook intake (definer)
-- Verifying a signal webhook needs the source's secret reference before any tenant context
-- exists. This function is the only unauthenticated read (ADR-0025): it returns the minimum
-- needed to verify the signature. Recording the verified signal happens afterwards as the
-- tenant's service principal, under RLS (ADR-0036).
CREATE FUNCTION auth.signal_source_target(p_source uuid)
  RETURNS TABLE (tenant_id uuid, company_id uuid, secret_ref text, status text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM set_config('app.definer', 'signal-webhook', true);
  RETURN QUERY SELECT s.tenant_id, s.company_id, s.secret_ref, s.status FROM public.signal_sources s WHERE s.id = p_source;
  PERFORM set_config('app.definer', '', true);
END $$;
CREATE POLICY signal_sources_webhook ON signal_sources FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'signal-webhook');
REVOKE ALL ON FUNCTION auth.signal_source_target(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.signal_source_target(uuid) TO app_runtime;
`.execute(db);
}
