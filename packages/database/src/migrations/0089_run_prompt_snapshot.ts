import { sql, type Kysely } from 'kysely';

/**
 * Run prompt snapshot (ADR-0102): the AI employee's name, role title and instructions are pinned
 * on the run when it is queued, in the same transaction as the run and its dispatch intent, so
 * the worker builds the system prompt from what was authorized (`agent_version`,
 * `instructions_digest`), never from the live employee row an edit may have changed meanwhile.
 *
 * - All three columns are set together or not at all. Runs queued before this migration keep
 *   NULL; the worker uses the live row for those only while its version and digest still match.
 * - The instructions must hash to the recorded `instructions_digest`.
 * - On insert, a snapshot must equal the employee row at the recorded version (the API holds a
 *   share lock on that row while it creates the run), so no caller can pin other text.
 * - Neither role has an UPDATE grant on these columns: the snapshot never changes.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs
  ADD COLUMN agent_name_snapshot text,
  ADD COLUMN role_title_snapshot text,
  ADD COLUMN instructions_snapshot text;

ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_prompt_snapshot_check CHECK (
  (agent_name_snapshot IS NULL AND role_title_snapshot IS NULL AND instructions_snapshot IS NULL)
  OR (agent_name_snapshot IS NOT NULL AND role_title_snapshot IS NOT NULL
      AND instructions_snapshot IS NOT NULL
      AND 'sha256:' || encode(sha256(convert_to(instructions_snapshot, 'UTF8')), 'hex')
          = instructions_digest));

CREATE FUNCTION agent_runs_prompt_snapshot_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- No snapshot (a run row written without one), or a partial one, which the CHECK refuses.
  IF NEW.agent_name_snapshot IS NULL OR NEW.role_title_snapshot IS NULL
     OR NEW.instructions_snapshot IS NULL THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM agents a
     WHERE a.tenant_id = NEW.tenant_id AND a.id = NEW.agent_id
       AND a.version = NEW.agent_version
       AND a.instructions_digest = NEW.instructions_digest
       AND a.name = NEW.agent_name_snapshot
       AND a.role_title = NEW.role_title_snapshot
       AND a.instructions = NEW.instructions_snapshot) THEN
    RAISE EXCEPTION 'the run prompt snapshot does not match the employee at version %', NEW.agent_version
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_runs_prompt_snapshot_matches BEFORE INSERT ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION agent_runs_prompt_snapshot_matches();
`.execute(db);
}
