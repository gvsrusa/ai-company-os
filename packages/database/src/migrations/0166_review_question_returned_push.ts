import { sql, type Kysely } from 'kysely';

/**
 * ADR-0183: "Question returned" as an opt-in browser push. One kind joins the ones a subscription
 * may ask for (up to 16); no existing subscription gains it:
 *
 * - `review_returned`: to the reviewer who asked, once the teammate asked returned the question
 *   as the wrong person to answer it (ADR-0178), while that return is still unresolved.
 *
 * It is about one stored question (`record_type = 'review_question'`); the episode is the kind and
 * the question (`review_returned:<id>`). A question is returned at most once (its reason is set
 * once), so the existing unique (subscription, episode) alerts one subscription at most once per
 * return. The teammate's reason never enters a delivery: the lock screen names the company and
 * the click opens the exact question, with its "Ask someone else" control, on the task page.
 *
 * Constraints only widen (from 0151's lists; no later migration widened them), so existing rows
 * satisfy them. No table is read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 16
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested','capability_question','run_outcome_unknown',
                     'tracker_conflict','review_question','review_answer',
                     'review_returned']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question','run_outcome_unknown','tracker_conflict',
           'review_question','review_answer','review_returned'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind = 'run_outcome_unknown') = (record_type = 'agent_run')
  AND (kind <> 'run_outcome_unknown' OR episode ~ '^outcome_unknown:[0-9a-f-]{36}$')
  AND (kind = 'tracker_conflict') = (record_type = 'tracker_conflict')
  AND (kind <> 'tracker_conflict' OR episode = 'tracker_conflict:' || record_id::text)
  AND (kind IN ('review_question','review_answer','review_returned'))
      = (record_type = 'review_question')
  AND (kind NOT IN ('review_question','review_answer','review_returned')
       OR episode = kind || ':' || record_id::text)
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'
       OR episode ~ '^stranded:[0-9a-f-]{36}:([0-9a-f-]{36}|requester):([0-9a-f-]{36}|role_cannot_answer|not_a_member|invited)$'));
`.execute(db);
}
