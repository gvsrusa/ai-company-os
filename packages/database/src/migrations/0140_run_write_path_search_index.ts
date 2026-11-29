import { sql, type Kysely } from 'kysely';

/**
 * ADR-0157: the Files written finder matches recorded write paths by literal suffix (an exact
 * path and an exact basename are suffixes too). An index on the reversed path of successful
 * `workspace_write` / `workspace_edit` events turns the suffix into a prefix range per tenant,
 * so the finder does not walk every event of the tenant's runs. Only the path is indexed, never
 * payload contents. Index only: no data changes; existing rows are indexed as they are.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE INDEX run_events_write_path_suffix_idx
  ON run_events (tenant_id, (reverse(payload->>'path')) text_pattern_ops)
  WHERE type = 'TOOL_SUCCEEDED' AND payload->>'tool' IN ('workspace_write', 'workspace_edit');
`.execute(db);
}
