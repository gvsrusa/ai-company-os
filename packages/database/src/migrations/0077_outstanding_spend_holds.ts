import { sql, type Kysely } from 'kysely';

/**
 * Outstanding model-spend holds across months (ADR-0090).
 *
 * The project spend screen pages through a project's unresolved positive holds (held or
 * ambiguous, reserved amount above zero) of every UTC month, oldest first, by a stable
 * `(created_at, id)` keyset. The existing index is by month and state; this partial index serves
 * the cross-month keyset without scanning settled and released rows, which are the vast majority
 * and final. Delivery-cost reads join reservations by run through the existing
 * `(tenant_id, run_id, step)` index. No data changes; existing rows are indexed as they are.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX model_spend_reservations_outstanding_idx
  ON model_spend_reservations (tenant_id, project_id, created_at, id)
  WHERE state IN ('held','ambiguous') AND reserved_micros > 0;
`.execute(db);
}
