import { sql, type Kysely } from 'kysely';

/**
 * Per-version impact results (ADR-0066). A pull request impact check (ADR-0060) used to compare
 * the candidate only with the latest published version, although consumers pin older ones. It
 * now compares the candidate with the latest version and with every distinct version an active
 * registered consumer pins, within a bounded budget, and records one entry per (interface,
 * version) in `version_results`:
 *
 * - `interfaceId`, `versionId`, `semanticVersion`, `digest` (the version's contract digest),
 *   `latest`, `compatibility`, `reason` (null when compared; `comparison_limit` when the budget
 *   was exhausted; `not_compared` when the spec itself could not be compared), capped findings,
 *   and the consumers pinned to that version with their environment.
 * - NULL on checks recorded before this migration: those are stale for a protected merge
 *   (`versions_not_checked`), so a fresh check is required.
 * - The shape is checked here (types, enum, bounded size) and parsed with the strict
 *   `ImpactVersionResult` schema in the API on write and read. Rows stay immutable.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE FUNCTION impact_version_results_valid(v jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_typeof(v) = 'array'
     AND jsonb_array_length(v) <= 5000
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(v) e
        WHERE jsonb_typeof(e) <> 'object'
           OR jsonb_typeof(e->'interfaceId') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e->'versionId') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e->'semanticVersion') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e->'digest') IS DISTINCT FROM 'string'
           OR jsonb_typeof(e->'latest') IS DISTINCT FROM 'boolean'
           OR (e->>'compatibility') IS NULL
           OR (e->>'compatibility') NOT IN ('compatible','potentially_breaking','breaking','unknown')
           OR NOT (e->'reason' = 'null'::jsonb
                   OR (e->>'reason') IN ('comparison_limit','not_compared'))
           OR ((e->>'compatibility') <> 'unknown' AND e->'reason' <> 'null'::jsonb)
           OR jsonb_typeof(e->'findings') IS DISTINCT FROM 'array'
           OR jsonb_array_length(e->'findings') > 20
           OR jsonb_typeof(e->'findingCount') IS DISTINCT FROM 'number'
           OR jsonb_typeof(e->'consumers') IS DISTINCT FROM 'array')
$$;

ALTER TABLE pull_request_impact_checks
  ADD COLUMN version_results jsonb
  CHECK (version_results IS NULL OR impact_version_results_valid(version_results));
-- The CHECK runs as the inserting role (functions are not executable by PUBLIC here).
GRANT EXECUTE ON FUNCTION impact_version_results_valid(jsonb) TO app_runtime;
`.execute(db);
}
