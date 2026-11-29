import { sql, type Kysely } from 'kysely';

/**
 * Run brief snapshot (ADR-0107): the task brief a run works from is pinned on the run when it is
 * queued, in the same transaction as the run and its dispatch intent, so the worker builds the
 * user message from what was authorized, never from the live task an edit may have changed.
 *
 * - `agent_runs.brief_snapshot` (jsonb): the task's title, description, ordered acceptance
 *   criteria, whether its title and description came from a tracker issue (`trackerText`), and
 *   the agreed requirements directly linked to it (id, key, version, statement) in key order.
 *   Runs queued before this migration keep NULL: their brief was never captured.
 * - `agent_run_brief(task)` builds that object from the task as the caller sees it (RLS applies:
 *   SECURITY INVOKER). The API pins its result; a `BEFORE INSERT` trigger requires a pinned
 *   brief to equal it, so no caller can pin other text.
 * - Capture is serialized with edits: the API holds the task `FOR UPDATE` (a task edit waits)
 *   and the linked requirements `FOR SHARE` (a supersession waits). Adding or removing a task's
 *   requirement link now takes a `FOR KEY SHARE` lock on the task, so it waits for a run being
 *   queued and the run sees the link either fully before or fully after.
 * - Neither role has an UPDATE grant on the column: the snapshot never changes.
 *
 * Only a nullable column, functions and triggers are added; existing rows are unaffected.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN brief_snapshot jsonb;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_brief_snapshot_shape CHECK (
  brief_snapshot IS NULL OR (
    jsonb_typeof(brief_snapshot) = 'object'
    AND jsonb_typeof(brief_snapshot -> 'title') = 'string'
    AND jsonb_typeof(brief_snapshot -> 'description') = 'string'
    AND jsonb_typeof(brief_snapshot -> 'acceptanceCriteria') = 'array'
    AND jsonb_typeof(brief_snapshot -> 'trackerText') = 'boolean'
    AND jsonb_typeof(brief_snapshot -> 'requirements') = 'array'));

-- plpgsql: the body is planned at call time, under the caller's RLS context.
CREATE FUNCTION agent_run_brief(p_task uuid) RETURNS jsonb LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT jsonb_build_object(
    'title', t.title,
    'description', t.description,
    'acceptanceCriteria', coalesce(t.acceptance_criteria, '[]'::jsonb),
    'trackerText', EXISTS (
      SELECT 1 FROM tracker_links k
       WHERE k.tenant_id = t.tenant_id AND k.task_id = t.id AND k.tracker_text_at IS NOT NULL),
    'requirements', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', r.id, 'key', r.key, 'version', r.version, 'statement', r.statement)
             ORDER BY r.seq, r.id)
        FROM requirements r
       WHERE r.tenant_id = t.tenant_id AND r.company_id = t.company_id AND r.status = 'agreed'
         AND EXISTS (
           SELECT 1 FROM requirement_links l
            WHERE l.tenant_id = t.tenant_id AND l.company_id = t.company_id
              AND l.requirement_id = r.id AND l.subject_type = 'task' AND l.subject_id = t.id)),
      '[]'::jsonb))
  FROM tasks t WHERE t.id = p_task);
END $$;
GRANT EXECUTE ON FUNCTION agent_run_brief(uuid) TO app_runtime;

CREATE FUNCTION agent_runs_brief_snapshot_matches() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.brief_snapshot IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.brief_snapshot IS DISTINCT FROM agent_run_brief(NEW.task_id) THEN
    RAISE EXCEPTION 'the run brief snapshot does not match the task brief'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_runs_brief_snapshot_matches BEFORE INSERT ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION agent_runs_brief_snapshot_matches();

-- A change to a task's requirement links waits for a run being queued on that task (which
-- holds the task FOR UPDATE), so the pinned brief never misses a link that committed first.
CREATE FUNCTION requirement_links_task_brief_lock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE l requirement_links;
BEGIN
  l := CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  IF l.subject_type = 'task' THEN
    PERFORM 1 FROM tasks t
     WHERE t.tenant_id = l.tenant_id AND t.id = l.subject_id
     FOR KEY SHARE;
  END IF;
  RETURN l;
END $$;
CREATE TRIGGER requirement_links_task_brief_lock BEFORE INSERT OR DELETE ON requirement_links
  FOR EACH ROW EXECUTE FUNCTION requirement_links_task_brief_lock();
`.execute(db);
}
