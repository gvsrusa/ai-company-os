import { sql, type Kysely } from 'kysely';

/**
 * Company "Changes since" reads (ADR-0110): one bounded time window across a company's
 * projects, merged from task transitions, run state events, pull requests, CI check evidence,
 * design reviews and capability decisions in (created_at, id) order.
 *
 * Indexes only, so the window scan does not walk every row of the tenant's largest histories:
 * task transitions and the run events the view shows, by company and time. No data changes;
 * existing rows are indexed as they are.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX task_transitions_company_time_idx
  ON task_transitions (tenant_id, company_id, created_at, id);
CREATE INDEX run_events_company_state_time_idx
  ON run_events (tenant_id, company_id, created_at, id)
  WHERE type IN ('RUN_QUEUED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED');
CREATE INDEX capability_decisions_company_time_idx
  ON capability_decisions (tenant_id, company_id, created_at, id);
`.execute(db);
}
