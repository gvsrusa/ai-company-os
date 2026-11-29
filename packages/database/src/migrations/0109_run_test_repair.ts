import { sql, type Kysely } from 'kysely';

/**
 * ADR-0122: verified publication recovery and one repair of a failing final test.
 *
 * - `agent_runs.test_repair`: the run-start choice to return the first failing pre-publication
 *   test report to the same run for one repair attempt. False for every existing run and by
 *   default; set only at insert. Neither role holds an UPDATE grant on it (agent_runs grants are
 *   per column), so the choice never changes after authorization. Only a run with a repository
 *   test profile (snapshotted by the database at insert) may ask for it.
 * - Two run event types: `TEST_REPAIR_REQUESTED` (the failing report went back to the run) and
 *   `PUBLICATION_CONFLICT` (a retried publication found a branch or pull request that does not
 *   hold the tested code; nothing was recorded as published).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN test_repair boolean NOT NULL DEFAULT false;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_test_repair_profile_check
  CHECK (NOT test_repair OR test_profile IS NOT NULL);

ALTER TABLE run_events DROP CONSTRAINT run_events_type_check;
ALTER TABLE run_events ADD CONSTRAINT run_events_type_check CHECK (type IN ('RUN_QUEUED','RUN_STARTED','MODEL_REQUESTED','MODEL_COMPLETED','MODEL_FAILED',
  'MODEL_FALLBACK','TOOL_REQUESTED','TOOL_ALLOWED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED','BUDGET_EXHAUSTED',
  'RUN_CANCELLED','RUN_FAILED','RUN_COMPLETED','WORKSPACE_PREPARED','SANDBOX_EXECUTED','ARTIFACT_RECORDED','PR_OPENED',
  'TEST_REPAIR_REQUESTED','PUBLICATION_CONFLICT'));
`.execute(db);
}
