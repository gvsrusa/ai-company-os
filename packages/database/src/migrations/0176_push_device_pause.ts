import { sql, type Kysely } from 'kysely';

/**
 * ADR-0193: pause one notification device until a chosen time.
 *
 * push_subscriptions.paused_until: one absolute instant until which this browser receives no
 * notifications; null (every existing row) when it is not paused. The sender re-reads it right
 * before every network attempt, a backoff retry included, and records a delivery planned while
 * it is in the future as skipped ("device paused"), so the device's history tells a paused skip
 * apart from a failed send and resuming never replays the alerts of the pause. The selected kinds
 * are a separate column and are never touched by a pause. Only the owner changes it: the existing
 * update policy is caller-scoped; the column grant is new.
 *
 * A nullable column whose check passes for every existing row; no row is read or changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions ADD COLUMN paused_until timestamptz
  CONSTRAINT push_subscriptions_paused_until_check CHECK (
    paused_until IS NULL OR paused_until > created_at);
GRANT UPDATE (paused_until) ON push_subscriptions TO app_runtime;
`.execute(db);
}
