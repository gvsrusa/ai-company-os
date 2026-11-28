import { sql, type Kysely } from 'kysely';

/**
 * Pinned-version impact carried through publication (ADR-0070).
 *
 * A change proposal now records the same bounded per-version comparison (ADR-0066) that change
 * simulations and pull request impact checks make, and the publication gate gates on the worst
 * outcome across those versions, not on the latest alone.
 *
 * - `version_results`: one entry per version that matters (the latest plus every distinct
 *   version an active registered consumer pins), shaped as `ImpactVersionResult` and checked
 *   with the 0052 function (types, enum, bounded size). Parsed strictly in the API.
 * - `evidence_digest`: sha256 over the canonical evidence the reviewer approves — candidate
 *   digest, rules version, baseline version and digest, every compared version with its digest,
 *   outcome and reason, and every consumer pin (edge, version, environment). Publication of a
 *   gated change recomputes it in the publishing transaction and refuses a mismatch
 *   (`publication_evidence_stale`).
 * - Both are NULL on proposals recorded before this migration (and only then together). Such a
 *   proposal cannot authorise a gated publication: a fresh proposal and review are required.
 * - Insert-only: app_runtime's column UPDATE grant (0007) does not include them, so an approval
 *   always approves exactly the recorded evidence.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE change_proposals
  ADD COLUMN version_results jsonb
    CHECK (version_results IS NULL OR impact_version_results_valid(version_results)),
  ADD COLUMN evidence_digest text
    CHECK (evidence_digest IS NULL OR evidence_digest ~ '^sha256:[0-9a-f]{64}$'),
  ADD CONSTRAINT change_proposals_evidence_pair
    CHECK ((version_results IS NULL) = (evidence_digest IS NULL));
`.execute(db);
}
