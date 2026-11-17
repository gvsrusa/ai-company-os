import { sql, type Kysely } from 'kysely';

/**
 * Approval hardening (ADR-0033, review fix round 1).
 *
 * - The policy snapshot and expiry of a request are derived in the database from the company's
 *   current policy (or the default: 1 approval, admin, 72 hours, version 0), never trusted from
 *   the inserting role. This closes a run-bound worker inserting a weaker snapshot.
 * - The snapshot changes only to the current policy, back to pending; that re-baseline also
 *   resets the expiry. Otherwise the expiry may only move earlier.
 * - expires_at is capped at created_at + 720 hours (the policy maximum) for every row.
 * - The worker may close (expire) an open request of its run's company whose expiry has passed,
 *   so a stale request does not block a new one. To do so it can read lapsed requests, including
 *   ones people raised; 0015 narrows this to merge requests for its own task's pull requests.
 *
 * Defaults are mirrored from DEFAULT_APPROVAL_POLICY and DEFAULT_POLICY_VERSION in @aicos/domain;
 * tests/migrations/approvals.test.ts asserts approval_policy_now() returns exactly those values.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE FUNCTION approval_policy_now(p_tenant uuid, p_company uuid, p_action text,
  OUT version integer, OUT required_approvals integer, OUT approver_role text, OUT expires_after_hours integer)
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
AS $$
BEGIN
  -- Runs as the caller, under the caller's row policies (plpgsql: planned at first use, not here).
  SELECT p.version, p.required_approvals, p.approver_role, p.expires_after_hours
    INTO version, required_approvals, approver_role, expires_after_hours
    FROM approval_policies p
   WHERE p.tenant_id = p_tenant AND p.company_id = p_company AND p.action = p_action;
  IF NOT FOUND THEN
    version := 0; required_approvals := 1; approver_role := 'admin'; expires_after_hours := 72;
  END IF;
END $$;
REVOKE ALL ON FUNCTION approval_policy_now(uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION approval_policy_now(uuid, uuid, text) TO app_runtime, aicos_worker;

CREATE FUNCTION approval_request_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record;
BEGIN
  SELECT * INTO p FROM approval_policy_now(NEW.tenant_id, NEW.company_id, NEW.action);
  NEW.policy_version := p.version;
  NEW.required_approvals := p.required_approvals;
  NEW.approver_role := p.approver_role;
  NEW.created_at := now();
  NEW.expires_at := now() + make_interval(hours => p.expires_after_hours);
  RETURN NEW;
END $$;
CREATE TRIGGER approval_requests_snapshot BEFORE INSERT ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION approval_request_snapshot();

ALTER TABLE approval_requests ADD CONSTRAINT approval_request_expiry_cap
  CHECK (expires_at <= created_at + interval '720 hours') NOT VALID;

CREATE OR REPLACE FUNCTION approval_request_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pair text := OLD.status || '>' || NEW.status;
  p record;
  rebaseline boolean;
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
  rebaseline := (NEW.policy_version, NEW.required_approvals, NEW.approver_role)
                IS DISTINCT FROM (OLD.policy_version, OLD.required_approvals, OLD.approver_role);
  IF rebaseline THEN
    -- Only to the company's current policy, back to pending; the expiry restarts with it.
    SELECT * INTO p FROM approval_policy_now(NEW.tenant_id, NEW.company_id, NEW.action);
    IF NEW.status <> 'pending'
       OR (NEW.policy_version, NEW.required_approvals, NEW.approver_role)
          IS DISTINCT FROM (p.version, p.required_approvals, p.approver_role) THEN
      RAISE EXCEPTION 'the policy snapshot changes only to the current policy, back to pending'
        USING ERRCODE = 'check_violation';
    END IF;
    NEW.expires_at := least(now() + make_interval(hours => p.expires_after_hours),
                            NEW.created_at + interval '720 hours');
  ELSIF NEW.expires_at > OLD.expires_at THEN
    RAISE EXCEPTION 'an approval request expiry can only move earlier' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Worker: close a lapsed open request of its run's company (status → expired only).
-- (Read access also covers the closed result: PostgreSQL checks the new row of an UPDATE with a
-- WHERE clause against the SELECT policies too.)
CREATE POLICY approval_requests_worker_lapsed ON approval_requests FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
         AND status IN ('pending','approved','expired') AND expires_at <= now());
CREATE POLICY approval_requests_worker_expire ON approval_requests FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
         AND status IN ('pending','approved') AND expires_at <= now())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND status = 'expired');
GRANT UPDATE (status) ON approval_requests TO aicos_worker;
`.execute(db);
}
