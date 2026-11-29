import { createHash } from 'node:crypto';

/**
 * ADR-0152: the workspace revision a test report or pull request names, recomputed from recorded
 * write digests: the base commit plus each changed path's final content digest, paths sorted.
 * The worker's `workspaceRevision` hashes the same bytes (a write's recorded digest is the
 * SHA-256 of exactly the UTF-8 content it hashes), so equal revisions mean the same state.
 */
export function revisionOf(
  baseSha: string,
  /** ADR-0164: `null` for a path the run deleted (hashed as `absent`, as the worker does). */
  files: ReadonlyMap<string, string /* "sha256:<hex>" */ | null>,
): string {
  const h = createHash('sha256');
  h.update(`base ${baseSha}\n`);
  for (const p of [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const d = files.get(p);
    h.update(`${p}\0${d === null ? 'absent' : (d ?? '').replace(/^sha256:/, '')}\n`);
  }
  return `sha256:${h.digest('hex')}`;
}
