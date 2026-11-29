import { sql, type Kysely } from 'kysely';

/**
 * ADR-0134: owners may be pushed when a run's outcome stays unknown.
 *
 * - `run_outcome_checks.unknown_episode` names one uninterrupted unknown period of a run's check,
 *   and `unknown_streak` counts the consecutive unknown observations in it. Both are the
 *   database's (the existing `unknown_since` trigger, replaced here): entering `unknown` starts a
 *   new episode at streak 1; every further unknown observation (`checks` moves) adds one, whether
 *   the execution service was unreachable or had no history; a claim alone changes nothing; an
 *   owner's closure (`abandoned`) keeps them; anything else (a healthy observation, a recovery, a
 *   run that ended by itself) clears them. Whatever a writer sets is replaced. Neither is part of
 *   the observation revision (ADR-0097).
 * - `run_outcome_unknown` joins the kinds a subscription may ask for (up to 12). No existing
 *   subscription gains it. Its deliveries are about an agent run (`record_type = 'agent_run'`)
 *   and its episode is the unknown period (`outcome_unknown:<episode>`), so one subscription is
 *   alerted at most once per period (the existing unique (subscription, episode)).
 *
 * Existing rows: checks are not backfilled. A check that was already `unknown` before this
 * migration has no episode; its next unknown observation starts one at streak 1 (when it first
 * became unknown and how often it was seen is not guessed). Push constraints only widen.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE run_outcome_checks ADD COLUMN unknown_episode uuid;
ALTER TABLE run_outcome_checks ADD COLUMN unknown_streak integer NOT NULL DEFAULT 0
  CHECK (unknown_streak >= 0);
ALTER TABLE run_outcome_checks ADD CONSTRAINT run_outcome_checks_unknown_episode_check
  CHECK ((unknown_episode IS NULL) = (unknown_streak = 0)) NOT VALID;

CREATE OR REPLACE FUNCTION run_outcome_check_unknown_since() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'unknown' THEN
    IF TG_OP = 'INSERT' OR OLD.state <> 'unknown' THEN
      NEW.unknown_since := coalesce(NEW.last_checked_at, now());
      NEW.unknown_episode := gen_random_uuid();
      NEW.unknown_streak := 1;
    ELSE
      NEW.unknown_since := OLD.unknown_since;
      IF OLD.unknown_episode IS NULL THEN
        -- An unknown check from before ADR-0134: its next observation starts the period.
        IF NEW.checks > OLD.checks THEN
          NEW.unknown_episode := gen_random_uuid();
          NEW.unknown_streak := 1;
        ELSE
          NEW.unknown_episode := NULL;
          NEW.unknown_streak := 0;
        END IF;
      ELSE
        NEW.unknown_episode := OLD.unknown_episode;
        NEW.unknown_streak := OLD.unknown_streak
          + CASE WHEN NEW.checks > OLD.checks THEN 1 ELSE 0 END;
      END IF;
    END IF;
  ELSIF NEW.state = 'abandoned' AND TG_OP = 'UPDATE' THEN
    NEW.unknown_since := OLD.unknown_since;
    NEW.unknown_episode := OLD.unknown_episode;
    NEW.unknown_streak := OLD.unknown_streak;
  ELSE
    NEW.unknown_since := NULL;
    NEW.unknown_episode := NULL;
    NEW.unknown_streak := 0;
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ push: run_outcome_unknown
ALTER TABLE push_subscriptions DROP CONSTRAINT push_subscriptions_kinds_check;
ALTER TABLE push_subscriptions ADD CONSTRAINT push_subscriptions_kinds_check CHECK (
  cardinality(kinds) BETWEEN 1 AND 12
  AND kinds <@ ARRAY['approval','task_review','failed_run','blocked_task','verification_due',
                     'staging_invalidated','migration_ready','plan_ready','plan_failed',
                     'rework_requested','capability_question','run_outcome_unknown']::text[]);
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_kind_check CHECK (
  kind IN ('approval','task_review','failed_run','blocked_task','verification_due',
           'staging_invalidated','migration_ready','plan_ready','plan_failed',
           'rework_requested','capability_question','run_outcome_unknown'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_type_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_type_check CHECK (record_type IN
  ('task','change_proposal','access_grant','capability_request','approval_request','deployment',
   'consumer_migration','plan_draft','agent_run'));
ALTER TABLE push_deliveries DROP CONSTRAINT push_deliveries_record_kind_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_record_kind_check CHECK (
  (kind IN ('verification_due','staging_invalidated')) = (record_type = 'deployment')
  AND (kind = 'migration_ready') = (record_type = 'consumer_migration')
  AND (kind IN ('plan_ready','plan_failed')) = (record_type = 'plan_draft')
  AND (kind = 'run_outcome_unknown') = (record_type = 'agent_run')
  AND (kind <> 'run_outcome_unknown' OR episode ~ '^outcome_unknown:[0-9a-f-]{36}$')
  AND (kind <> 'rework_requested' OR record_type = 'task')
  AND (kind <> 'rework_requested' OR episode ~ '^rework:[0-9a-f-]{36}$')
  AND (kind <> 'capability_question' OR record_type = 'capability_request')
  AND (kind <> 'capability_question'
       OR episode ~ '^question:[0-9a-f-]{36}:([0-9a-f-]{36}|requester)$'
       OR episode ~ '^stranded:[0-9a-f-]{36}:([0-9a-f-]{36}|requester):([0-9a-f-]{36}|role_cannot_answer|not_a_member|invited)$'));
`.execute(db);
}
