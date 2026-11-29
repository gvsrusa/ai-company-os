import { sql, type Kysely } from 'kysely';

/**
 * ADR-0117: requested rework (ADR-0112) becomes an opt-in browser push kind.
 *
 * - `rework_requested` joins the kinds a subscription may ask for (up to 10). No existing
 *   subscription gains it: a person turns it on.
 * - A `rework_requested` delivery is about a task (`record_type = 'task'`); its episode is the
 *   rework transition (`rework:<transition id>`), so one subscription is alerted at most once per
 *   rework (the existing unique (subscription, episode)).
 *
 * Constraints only; existing rows already satisfy the widened checks.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 10
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$'));
`.execute(db);
}
