import { sql, type Kysely } from 'kysely';

/**
 * ADR-0128: start the first coding run from the baseline the founder checked, and honour the
 * one-test-repair choice in plan launches and deferred runs.
 *
 * - `agent_runs.baseline_check_id` / `baseline_sha`: the passing baseline check a run was
 *   started from, and the commit it tested. Set only at insert (agent_runs UPDATE grants are per
 *   column and name neither), so a branch advance after authorization never moves the run. The
 *   database fills `baseline_sha` from the check itself (a supplied value is replaced) and
 *   refuses a check that is not a completed passing check of the task's repository, on the run's
 *   execution environment (platform or the same pool), with the test profile the run snapshots.
 *   The API re-checks the same facts, the runner image and the provider head before inserting.
 * - `task_run_intents.test_repair`: the one-repair choice made when a run was authorized in
 *   advance (task page or plan launch). False for every existing intent and by default; it keeps
 *   its value for the intent's life (no UPDATE grant, and the guard keeps it).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN baseline_check_id uuid;
ALTER TABLE agent_runs ADD COLUMN baseline_sha text CHECK (baseline_sha ~ '^[0-9a-f]{40}$');
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_baseline_pin_check
  CHECK ((baseline_check_id IS NULL) = (baseline_sha IS NULL));
-- Validating the new foreign key reads every tenant's rows as the owner, which FORCE RLS would
-- hide; relaxed for the owner inside this migration's transaction only (as in 0105).
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE repository_baseline_checks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_baseline_check_fk
  FOREIGN KEY (tenant_id, company_id, baseline_check_id)
  REFERENCES repository_baseline_checks (tenant_id, company_id, id);
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE repository_baseline_checks FORCE ROW LEVEL SECURITY;
CREATE INDEX agent_runs_baseline_check_idx ON agent_runs (tenant_id, baseline_check_id)
  WHERE baseline_check_id IS NOT NULL;

-- Fires after agent_runs_test_profile_snapshot (trigger names order BEFORE triggers), so the
-- run's profile snapshot is known here.
CREATE FUNCTION agent_runs_tested_baseline_pin() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c record;
  repo uuid;
BEGIN
  IF NEW.baseline_check_id IS NULL THEN
    NEW.baseline_sha := NULL;
    RETURN NEW;
  END IF;
  SELECT b.company_id, b.repository_id, b.worker_pool_id, b.status, b.report, b.test_profile,
         b.commit_sha
    INTO c
    FROM repository_baseline_checks b
   WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.baseline_check_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'baseline_check_missing: the baseline check was not found'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  SELECT t.repository_id INTO repo FROM tasks t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.task_id;
  IF c.status IS DISTINCT FROM 'completed' OR c.report->>'outcome' IS DISTINCT FROM 'passed'
     OR c.report->>'passed' IS DISTINCT FROM 'true' THEN
    RAISE EXCEPTION 'baseline_not_passing: a run starts only from a completed passing baseline check'
      USING ERRCODE = 'check_violation';
  END IF;
  IF c.company_id IS DISTINCT FROM NEW.company_id OR c.repository_id IS DISTINCT FROM repo
     OR c.worker_pool_id IS DISTINCT FROM NEW.worker_pool_id THEN
    RAISE EXCEPTION 'baseline_other_selection: the baseline check is of another repository or execution environment'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.test_profile IS NULL
     OR c.test_profile->>'runner' IS DISTINCT FROM NEW.test_profile->>'runner'
     OR c.test_profile->>'version' IS DISTINCT FROM NEW.test_profile->>'version' THEN
    RAISE EXCEPTION 'baseline_profile_changed: the baseline check ran another test profile'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.baseline_sha := c.commit_sha;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION agent_runs_tested_baseline_pin() FROM PUBLIC;
CREATE TRIGGER agent_runs_tested_baseline_pin BEFORE INSERT ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION agent_runs_tested_baseline_pin();

-- ------------------------------------------------------------------ deferred test repair
ALTER TABLE task_run_intents ADD COLUMN test_repair boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION task_run_intent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.agent_id, NEW.task_version, NEW.expires_at,
      NEW.created_by, NEW.created_at, NEW.test_repair)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.agent_id, OLD.task_version,
      OLD.expires_at, OLD.created_by, OLD.created_at, OLD.test_repair) THEN
    RAISE EXCEPTION 'a run intent keeps its scope and terms' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'active' THEN
    RAISE EXCEPTION 'a % run intent is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
`.execute(db);
}
