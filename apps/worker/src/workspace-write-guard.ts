import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { checkWrite, safePath, WorkspacePathError } from './workspace.js';
import { REVISION_PATTERN } from './workspace-edit.js';

/**
 * ADR-0159: the precondition of a whole-file write (`workspace_write`) on runs that offer it.
 * The same code serves the platform worker and private pools.
 *
 * A guarded write either creates a new file (`ifAbsent: true`, or no precondition at all: a
 * write without a revision only ever creates) or replaces one revision of an existing file
 * (`revision`, the SHA-256 of the file's bytes as reads, writes and edits give it). The precondition is checked against the committed working copy before the
 * write is marked pending, so a refused write touches no disk, records no file version and moves
 * no workspace state or cursor.
 */
export type WriteGuard = { ifAbsent: true } | { revision: string };

const refused = (m: string) => new WorkspacePathError(m);

/** The guard a guarded write's arguments carry, validated without touching any disk. */
export function writeGuardRequest(args: Record<string, unknown>): WriteGuard {
  const absent = args.ifAbsent;
  const revision = args.revision;
  if (absent !== undefined && absent !== null && typeof absent !== 'boolean')
    throw refused('ifAbsent must be true or false; nothing was written');
  const hasRevision = revision !== undefined && revision !== null;
  if (absent === true && hasRevision)
    throw refused(
      'set either ifAbsent (create a new file) or revision (replace that revision), not both; nothing was written',
    );
  if (absent === true) return { ifAbsent: true };
  // Without a revision a write only creates: it can never replace a file it did not read.
  if (!hasRevision && absent === undefined) return { ifAbsent: true };
  if (!hasRevision)
    throw refused(
      'to replace an existing file, set revision to the revision of the file you read (from workspace_read, or the sha256 of your last workspace_write or workspace_edit of it); without it a write only creates a new file; nothing was written',
    );
  if (typeof revision !== 'string' || !REVISION_PATTERN.test(revision))
    throw refused(
      'revision must be the file revision sha256:<64 lowercase hex characters> from workspace_read or from the last workspace_write or workspace_edit of the file; nothing was written',
    );
  return { revision };
}

/**
 * Whether the guard holds for a file whose current revision is `current` (null: no such file).
 * Throws the refusal the model sees; returns whether the write creates the file.
 */
export function guardHolds(rel: string, guard: WriteGuard, current: string | null): boolean {
  if ('ifAbsent' in guard) {
    if (current !== null)
      throw refused(
        `${rel.slice(0, 200)} already exists (file exists; its revision is ${current}); nothing was written. Read it and replace it with revision set to the revision you read, or change it with workspace_edit`,
      );
    return true;
  }
  if (current === null)
    throw refused(
      `there is no file at ${rel.slice(0, 200)} to replace (no such file); nothing was written. Create it with ifAbsent set to true`,
    );
  if (current !== guard.revision)
    throw refused(
      `the file changed since revision ${guard.revision.slice(0, 19)}… (its revision is now ${current}); nothing was written. Read the file again and write it from its current content`,
    );
  return false;
}

/** The revision of the file at `rel` in the working copy, or null when there is none. */
export async function currentRevision(root: string, rel: string): Promise<string | null> {
  const abs = safePath(root, rel);
  const st = await lstat(abs).catch((e: unknown) => {
    if ((e as { code?: string }).code === 'ENOENT' || (e as { code?: string }).code === 'ENOTDIR')
      return null;
    throw e;
  });
  if (!st) return null;
  if (st.isSymbolicLink()) throw refused('symlinks are not followed');
  if (!st.isFile())
    throw refused(`${rel.slice(0, 200)} is not a regular file; nothing was written`);
  // O_NOFOLLOW: a link swapped in after the check is refused by the kernel, never followed.
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const h = createHash('sha256');
    for await (const chunk of fh.createReadStream({ autoClose: false })) h.update(chunk as Buffer);
    return `sha256:${h.digest('hex')}`;
  } finally {
    await fh.close();
  }
}

/**
 * Checks a guarded write against the working copy at `root` (which holds exactly the committed
 * state) before anything is marked pending or written. Returns the normalized path and whether
 * the write creates the file.
 */
export async function checkGuardedWrite(
  root: string,
  rel: unknown,
  content: unknown,
  guard: WriteGuard,
): Promise<{ path: string; created: boolean }> {
  const p = await checkWrite(root, rel, content);
  return { path: p, created: guardHolds(p, guard, await currentRevision(root, p)) };
}
