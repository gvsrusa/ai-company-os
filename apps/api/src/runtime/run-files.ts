import { createHash } from 'node:crypto';

/**
 * ADR-0152: the workspace revision a test report or pull request names, recomputed from recorded
 * write digests: the base commit plus each changed path's final content digest, paths sorted.
 * The worker's `workspaceRevision` hashes the same bytes (a write's recorded digest is the
 * SHA-256 of exactly the UTF-8 content it hashes), so equal revisions mean the same state.
 */
export function revisionOf(
  baseSha: string,
  files: ReadonlyMap<string, string /* "sha256:<hex>" */>,
): string {
  const h = createHash('sha256');
  h.update(`base ${baseSha}\n`);
  for (const p of [...files.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)))
    h.update(`${p}\0${(files.get(p) ?? '').replace(/^sha256:/, '')}\n`);
  return `sha256:${h.digest('hex')}`;
}
