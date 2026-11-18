import { sql, type Kysely } from 'kysely';

/**
 * Members may only cancel an open pool job (RUN-012; ADR-0046 amendment, final review M-3).
 *
 * 0030 gave app_runtime one FOR ALL policy plus UPDATE (status, lease_expires_at, finished_at),
 * so a member-context code path could flip a leased job back to `queued` or re-mark it `leased`
 * with an arbitrary expiry (the CHECKs already block completed, failed and expired). The only
 * member writer is run cancellation, so the policy is split: members read metadata as before,
 * and an UPDATE must start from an open job (`queued` or `leased`) and end as `cancelled`.
 * Leases, results and expiry stay with the pool-token definers and the run-bound worker.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
DROP POLICY pool_jobs_runtime ON pool_jobs;
CREATE POLICY pool_jobs_runtime_read ON pool_jobs FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY pool_jobs_runtime_cancel ON pool_jobs FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND status IN ('queued','leased'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND status = 'cancelled');
`.execute(db);
}
