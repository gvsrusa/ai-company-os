import { sql, type Kysely } from 'kysely';

/**
 * ADR-0130: a provider question whose holder can no longer answer it (ADR-0125) is an owner's
 * work-queue item, and may be pushed to owners under the existing `capability_question` opt-in.
 *
 * Such a delivery's episode names the question, its assignment and the loss of eligibility:
 * `stranded:<decision>:<assignment|requester>:<cause>`, where the cause is the holder's open
 * suspension (its id) or why else they cannot answer (`role_cannot_answer`, `not_a_member`,
 * `invited`). A later, separate suspension is a new episode and may alert again. Only the
 * delivery check widens: existing rows already satisfy it, so nothing is backfilled.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'
       OR episode ~ '^stranded:[0-9a-f-]{36}:([0-9a-f-]{36}|requester):([0-9a-f-]{36}|role_cannot_answer|not_a_member|invited)$'));
`.execute(db);
}
