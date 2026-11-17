import { sql, type Kysely } from 'kysely';

/**
 * Approval policies and gated high-risk actions (PRD ORG-005, OPS-003, NFR-002; SAD §9.2).
 * ADR-0033 (amends ADR-0027).
 *
 * - approval_policies: per company and action, how many distinct approvers of which minimum role
 *   are needed and how long a request stays open. No row means the conservative default in
 *   @aicos/domain (version 0); nothing is written on read.
 * - approval_requests: the exact target of one gated action (jsonb plus its sha256 digest), who
 *   asked (a person, or an agent through its run), the policy version it was raised under, and
 *   its lifecycle. Target and requester are immutable; the status moves only along the guarded
 *   transitions. At most one open (pending/approved) request exists per action and target.
 * - approval_decisions: append-only. One decision per person per policy version. A person never
 *   decides their own request, and nobody decides a request raised by a run they started
 *   (separation of duties, enforced here as well as in the API).
 * - The run-bound worker may insert a pending request for its own run, as its agent, in its
 *   run's company, and read the requests of its run. It cannot decide or execute anything.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE approval_policies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z_]{0,30}\\.[a-z][a-z_]{0,30}$'),
  required_approvals integer NOT NULL CHECK (required_approvals BETWEEN 1 AND 3),
  approver_role text NOT NULL CHECK (approver_role IN ('owner','admin','member')),
  expires_after_hours integer NOT NULL CHECK (expires_after_hours BETWEEN 1 AND 720),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id, action),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE TRIGGER approval_policies_versioned BEFORE UPDATE ON approval_policies FOR EACH ROW EXECUTE FUNCTION bump_version();

CREATE TABLE approval_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  action text NOT NULL CHECK (action ~ '^[a-z][a-z_]{0,30}\\.[a-z][a-z_]{0,30}$'),
  target jsonb NOT NULL CHECK (jsonb_typeof(target) = 'object' AND octet_length(target::text) <= 4096),
  target_digest text NOT NULL CHECK (target_digest ~ '^sha256:[0-9a-f]{64}$'),
  requested_by_type text NOT NULL CHECK (requested_by_type IN ('human','agent')),
  requested_by_id uuid NOT NULL,
  -- The run an agent asked from; its initiator may not decide the request.
  run_id uuid,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  -- The policy the request is decided under (a snapshot, re-taken when the policy changes).
  policy_version integer NOT NULL CHECK (policy_version >= 0),
  required_approvals integer NOT NULL CHECK (required_approvals BETWEEN 1 AND 3),
  approver_role text NOT NULL CHECK (approver_role IN ('owner','admin','member')),
  evidence_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(evidence_ids) <= 20),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected','expired','revoked','executed','failed')),
  expires_at timestamptz NOT NULL,
  -- The execution attempt (executed or failed) and its outcome.
  executed_by uuid,
  executed_at timestamptz,
  execution_result jsonb CHECK (jsonb_typeof(execution_result) = 'object'),
  error text CHECK (length(error) BETWEEN 1 AND 2000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  CONSTRAINT approval_request_agent_has_run CHECK ((requested_by_type = 'agent') = (run_id IS NOT NULL)),
  CONSTRAINT approval_request_attempt CHECK (
    (status IN ('executed','failed')) = (executed_by IS NOT NULL AND executed_at IS NOT NULL)),
  CONSTRAINT approval_request_result CHECK ((status = 'executed') = (execution_result IS NOT NULL)),
  CONSTRAINT approval_request_error CHECK ((status = 'failed') = (error IS NOT NULL))
);
CREATE INDEX approval_requests_company_idx ON approval_requests (tenant_id, company_id, status, created_at DESC);
CREATE UNIQUE INDEX approval_requests_one_open ON approval_requests (tenant_id, action, target_digest)
  WHERE status IN ('pending','approved');

-- The request (what, which target, who asked, why) is immutable; only the lifecycle moves, never
-- out of a closed state. A policy change sends an open request back to pending (re-approval).
CREATE FUNCTION approval_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF (NEW.company_id, NEW.action, NEW.target, NEW.target_digest, NEW.requested_by_type,
      NEW.requested_by_id, NEW.run_id, NEW.reason, NEW.evidence_ids)
     IS DISTINCT FROM
     (OLD.company_id, OLD.action, OLD.target, OLD.target_digest, OLD.requested_by_type,
      OLD.requested_by_id, OLD.run_id, OLD.reason, OLD.evidence_ids) THEN
    RAISE EXCEPTION 'an approval request and its target are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('rejected','expired','revoked','executed','failed') THEN
    RAISE EXCEPTION 'a % approval request is closed', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status AND pair NOT IN ('pending>approved','pending>rejected','pending>expired',
      'pending>revoked','approved>executed','approved>failed','approved>expired','approved>revoked',
      'approved>pending') THEN
    RAISE EXCEPTION 'illegal approval request transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.policy_version, NEW.required_approvals, NEW.approver_role)
     IS DISTINCT FROM (OLD.policy_version, OLD.required_approvals, OLD.approver_role)
     AND (NEW.status <> 'pending' OR NEW.policy_version = OLD.policy_version) THEN
    RAISE EXCEPTION 'the policy snapshot changes only with a new policy version, back to pending'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_requests_guard BEFORE UPDATE ON approval_requests FOR EACH ROW EXECUTE FUNCTION approval_request_guard();
CREATE TRIGGER approval_requests_versioned BEFORE UPDATE ON approval_requests FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

CREATE TABLE approval_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  decision text NOT NULL CHECK (decision IN ('approved','rejected')),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  policy_version integer NOT NULL CHECK (policy_version >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, request_id, actor_id, policy_version),
  FOREIGN KEY (tenant_id, company_id, request_id) REFERENCES approval_requests (tenant_id, company_id, id)
);
CREATE INDEX approval_decisions_request_idx ON approval_decisions (tenant_id, request_id, created_at);
CREATE TRIGGER approval_decisions_immutable BEFORE UPDATE OR DELETE ON approval_decisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Separation of duties (defense in depth for the API rule).
CREATE FUNCTION approval_decision_separation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_type text; v_by uuid; v_run uuid;
BEGIN
  SELECT a.requested_by_type, a.requested_by_id, a.run_id INTO v_type, v_by, v_run
    FROM approval_requests a WHERE a.id = NEW.request_id AND a.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval request % not found', NEW.request_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF v_type = 'human' AND v_by = NEW.actor_id THEN
    RAISE EXCEPTION 'a requester cannot decide their own approval request' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF v_run IS NOT NULL AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = v_run AND r.initiated_by = NEW.actor_id) THEN
    RAISE EXCEPTION 'the person who started the requesting run cannot decide it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_decisions_separation BEFORE INSERT ON approval_decisions
  FOR EACH ROW EXECUTE FUNCTION approval_decision_separation();

-- Evidence of an executed gated action points at its request.
ALTER TABLE evidence_records DROP CONSTRAINT evidence_records_subject_type_check;
ALTER TABLE evidence_records ADD CONSTRAINT evidence_records_subject_type_check
  CHECK (subject_type IN ('interface_version','dependency_edge','repository','task','run','capability_request','design_concept','pull_request','access_grant','change_proposal','approval_request')) NOT VALID;

-- ------------------------------------------------------------------ RLS: members
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['approval_policies','approval_requests','approval_decisions'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;
REVOKE ALL ON approval_policies, approval_requests, approval_decisions FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (required_approvals, approver_role, expires_after_hours, updated_by, updated_at)
  ON approval_policies TO app_runtime;
GRANT SELECT, INSERT, UPDATE (status, policy_version, required_approvals, approver_role, executed_by,
  executed_at, execution_result, error)
  ON approval_requests TO app_runtime;
GRANT SELECT, INSERT ON approval_decisions TO app_runtime;

-- ------------------------------------------------------------------ RLS: worker (own run only)
CREATE POLICY approval_policies_worker ON approval_policies FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY approval_requests_worker_read ON approval_requests FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
CREATE POLICY approval_requests_worker_insert ON approval_requests FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND status = 'pending' AND requested_by_type = 'agent'
              AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
              AND requested_by_id = (SELECT r.agent_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
-- The merge tool names a pull request of the run's task (opened by an earlier run).
CREATE POLICY pull_requests_worker_task ON pull_requests FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
GRANT SELECT ON approval_policies TO aicos_worker;
GRANT SELECT, INSERT ON approval_requests TO aicos_worker;
`.execute(db);
}
