import { sql, type Kysely } from 'kysely';

/**
 * ADR-0186: "Accepted work reopened" as an opt-in browser push. One kind joins the ones a
 * subscription may ask for (up to 17); no existing subscription gains it:
 *
 * - `knowledge_reopened`: to a reviewer named on an acceptance (its receipt's `reviewer_id`) that
 *   a knowledge correction reopened for review (ADR-0173/0176/0181), while at least one of that
 *   reviewer's affected acceptances is still undecided for the current correction.
 *
 * It is about one corrected knowledge version (`record_type = 'knowledge_item'`). The episode is
 * the version and the correction its decisions bind to: `knowledge_reopened:<version>:invalidated`
 * for an invalidated version, else `knowledge_reopened:<version>:<lineage head>:current|invalidated`.
 * The existing unique (subscription, episode) therefore alerts one device at most once per
 * correction episode however many of the reviewer's acceptances it reopened; a new head, or the
 * head being invalidated, is a new episode.
 *
 * Constraints only widen (from 0166's lists, the latest to widen them), so existing rows satisfy
 * them. No table is read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 17
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested','capability_question','run_outcome_unknown',
                     'tracker_conflict','review_question','review_answer',
                     'review_returned','knowledge_reopened']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question','run_outcome_unknown','tracker_conflict',
           'review_question','review_answer','review_returned','knowledge_reopened'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration','plan_draft','agent_run','tracker_conflict','review_question',
   'knowledge_item'));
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
  AND (kind = 'knowledge_reopened') = (record_type = 'knowledge_item')
  AND (kind <> 'knowledge_reopened'
       OR episode ~ ('^knowledge_reopened:' || record_id::text
                     || ':(invalidated|[0-9a-f-]{36}:(current|invalidated))$'))
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'
       OR episode ~ '^stranded:[0-9a-f-]{36}:([0-9a-f-]{36}|requester):([0-9a-f-]{36}|role_cannot_answer|not_a_member|invited)$'));
`.execute(db);
}
