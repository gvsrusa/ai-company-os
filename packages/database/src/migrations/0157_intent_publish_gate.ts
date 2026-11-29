import { sql, type Kysely } from 'kysely';

/**
 * ADR-0174.
 *
 * 1. A run intent carries the "publish only if green" choice (ADR-0169) for the run it starts:
 *    `task_run_intents.publish_only_if_green`, false for every existing intent and by default.
 *    Written only at insert (app_runtime holds no UPDATE grant on it) and listed with the other
 *    terms in the guard, so it never changes after authorization. A new failure code,
 *    `publish_gate_unavailable`: when the last blocker clears, the run could no longer withhold a
 *    failing publication (no repository or workspace tools any more, or no online worker of the
 *    employee's private pool has the feature), so nothing started.
 * 2. The guard also names the 0153 pin columns among the terms (they already had no UPDATE grant).
 * 3. An index for the work queue's derived "authorization expired" item: active intents with no
 *    bound run, by expiry.
 *
 * The CHECK replacement validates existing rows as the owner; FORCE RLS is lifted around it inside
 * this migration's transaction only (as in 0153).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE task_run_intents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE task_run_intents ADD COLUMN publish_only_if_green boolean NOT NULL DEFAULT false;
ALTER TABLE task_run_intents DROP CONSTRAINT task_run_intents_failure_code_check;
ALTER TABLE task_run_intents ADD CONSTRAINT task_run_intents_failure_code_check
  CHECK (failure_code IN ('expired','task_changed','author_not_allowed','not_ready','source_unavailable',
                          'publish_gate_unavailable'));
ALTER TABLE task_run_intents FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION task_run_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.agent_id, NEW.task_version, NEW.expires_at,
      NEW.created_by, NEW.created_at, NEW.test_repair, NEW.publish_only_if_green,
      NEW.start_from_run_id, NEW.start_from_terminal_seq, NEW.start_from_manifest_digest,
      NEW.start_from_base_sha)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.agent_id, OLD.task_version,
      OLD.expires_at, OLD.created_by, OLD.created_at, OLD.test_repair, OLD.publish_only_if_green,
      OLD.start_from_run_id, OLD.start_from_terminal_seq, OLD.start_from_manifest_digest,
      OLD.start_from_base_sha) THEN
    RAISE EXCEPTION 'a run intent keeps its scope and terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'active' THEN
    RAISE EXCEPTION 'a % run intent is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE INDEX task_run_intents_pending_expiry ON task_run_intents (tenant_id, expires_at)
  WHERE state = 'active' AND run_id IS NULL;
`.execute(db);
}
