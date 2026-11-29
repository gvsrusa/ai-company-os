import { sql, type Kysely } from 'kysely';

/**
 * ADR-0173: the Files written finder folds every successful file operation of a run and path
 * (`workspace_write`, `workspace_edit` and, since ADR-0164, `workspace_delete`) by event sequence,
 * so a deletion is found and a "Deleted last" filter can answer which run left a path absent.
 * The reversed-path suffix index of 0140 is widened to the same three tools, so the finder's
 * suffix range still reads only indexed recorded paths. Only the path is indexed, never payload
 * contents. Index only: no data changes; existing rows are indexed as they are.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX run_events_operation_path_suffix_idx
  ON run_events (tenant_id, (reverse(payload->>'path')) text_pattern_ops)
  WHERE type = 'TOOL_SUCCEEDED'
    AND payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete');
DROP INDEX run_events_write_path_suffix_idx;
`.execute(db);
}
