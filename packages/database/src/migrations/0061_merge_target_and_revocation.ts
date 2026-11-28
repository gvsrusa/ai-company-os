import { sql, type Kysely } from 'kysely';

/**
 * ADR-0075: one server-authoritative pull_request.merge target, and withdrawing an outstanding
 * approval.
 *
 * - Run-bound worker reads (its run's company; impact checks only of its run's task's pull
 *   requests) of exactly what the shared merge-target builder reads to bind contract evidence
 *   (ADR-0063): the repository merge policy, the impact checks, and registered dependency edges.
 *   Read-only; the worker still only inserts a pending request.
 * - The merge executor refreshes the tracked destination branch (pull_requests.base_branch).
 * - Revocation: who withdrew an open (pending or approved) request, when, and why. Only an active
 *   owner or admin revokes, as themselves; the time is the database's. The status transitions
 *   (pending/approved → revoked) already exist (0013/0014); a revoked request is closed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ revocation
ALTER TABLE approval_requests
  ADD COLUMN revoked_by uuid,
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN revoke_reason text CHECK (length(revoke_reason) BETWEEN 1 AND 2000);
-- NOT VALID: no code path revoked before this migration; a closed row can never change again.
ALTER TABLE approval_requests ADD CONSTRAINT approval_request_revocation
  CHECK ((status = 'revoked')
         = (revoked_by IS NOT NULL AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL))
  NOT VALID;

CREATE FUNCTION approval_request_revocation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'revoked' AND OLD.status IS DISTINCT FROM 'revoked' THEN
    IF NEW.revoked_by IS DISTINCT FROM auth.current_user_id()
       OR coalesce(auth.membership_role(NEW.tenant_id), '') NOT IN ('owner','admin') THEN
      RAISE EXCEPTION 'only an active owner or admin revokes an approval request, as themselves'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    NEW.revoked_at := now();
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER approval_requests_revocation BEFORE UPDATE ON approval_requests
  FOR EACH ROW EXECUTE FUNCTION approval_request_revocation_guard();

GRANT UPDATE (revoked_by, revoked_at, revoke_reason) ON approval_requests TO app_runtime;

-- The merge executor records the destination branch GitHub reports (a retarget keeps the head).
GRANT UPDATE (base_branch) ON pull_requests TO app_runtime;

-- ------------------------------------------------------------------ worker: merge target reads
CREATE POLICY repository_merge_policies_worker ON repository_merge_policies FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY dependency_edges_worker ON dependency_edges FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY pull_request_impact_checks_worker ON pull_request_impact_checks FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND pull_request_id IN (
           SELECT p.id FROM pull_requests p
            WHERE p.tenant_id = auth.current_tenant_id()
              AND p.task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id())));
GRANT SELECT ON repository_merge_policies, dependency_edges, pull_request_impact_checks TO aicos_worker;
`.execute(db);
}
