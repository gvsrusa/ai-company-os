import { sql, type Kysely } from 'kysely';

/**
 * ADR-0142: the last notification attempt per browser.
 *
 * push_deliveries.last_attempt_at: when the push sender last made an HTTP request to the push
 * service for this delivery (a refused address or a dropped connection included). A 429/503
 * keeps the row pending with a new `not_before` (ADR-0109), so neither `created_at` nor
 * `finished_at` says when that attempt happened; this column does. Only the sender, as the
 * tenant's service principal, writes it (the existing update policy is service-only; the column
 * grant is new). The subscriber reads it through the existing caller-scoped read policy.
 *
 * A nullable column whose check passes for every existing row (null: attempt time not
 * recorded, which is how rows written before this migration are explained); no row is changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_deliveries ADD COLUMN last_attempt_at timestamptz
  CONSTRAINT push_deliveries_last_attempt_check CHECK (last_attempt_at IS NULL OR attempts > 0);
GRANT UPDATE (last_attempt_at) ON push_deliveries TO app_runtime;
`.execute(db);
}
