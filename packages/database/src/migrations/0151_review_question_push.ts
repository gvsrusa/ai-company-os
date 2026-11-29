import { sql, type Kysely } from 'kysely';

/**
 * ADR-0168: review questions as opt-in browser pushes. Two kinds join the ones a subscription may
 * ask for (up to 15); no existing subscription gains them:
 *
 * - `review_question` ("Question for you"): to the teammate a review question was asked of.
 * - `review_answer` ("Answer ready"): to the reviewer who asked, once the teammate answered.
 *
 * Both are about one stored question (`record_type = 'review_question'`); the episode is the kind
 * and the question (`review_question:<id>`, `review_answer:<id>`), so one subscription is alerted
 * at most once per question and kind (the existing unique (subscription, episode)). Question and
 * answer text never enter a delivery: the lock screen names the company and the click opens the
 * exact question on the authenticated task page.
 *
 * Constraints only widen (from 0146's lists), so existing rows satisfy them. No table is read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 15
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested','capability_question','run_outcome_unknown',
                     'tracker_conflict','review_question','review_answer']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question','run_outcome_unknown','tracker_conflict',
           'review_question','review_answer'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration','plan_draft','agent_run','tracker_conflict','review_question'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind = 'run_outcome_unknown') = (record_type = 'agent_run')
  AND (kind <> 'run_outcome_unknown' OR episode ~ '^outcome_unknown:[0-9a-f-]{36}$')
  AND (kind = 'tracker_conflict') = (record_type = 'tracker_conflict')
  AND (kind <> 'tracker_conflict' OR episode = 'tracker_conflict:' || record_id::text)
  AND (kind IN ('review_question','review_answer')) = (record_type = 'review_question')
  AND (kind NOT IN ('review_question','review_answer') OR episode = kind || ':' || record_id::text)
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'
       OR episode ~ '^stranded:[0-9a-f-]{36}:([0-9a-f-]{36}|requester):([0-9a-f-]{36}|role_cannot_answer|not_a_member|invited)$'));
`.execute(db);
}
