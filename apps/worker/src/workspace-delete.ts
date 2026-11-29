import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { assertNoSymlink, safePath, WorkspacePathError } from './workspace.js';
import { REVISION_PATTERN } from './workspace-edit.js';

/**
 * ADR-0164: a revision-checked deletion of one existing regular file of the working copy
 * (`workspace_delete`). The same code serves the platform worker and private pools.
 *
 * The request names the revision the agent read (the SHA-256 of the file's bytes, as reads,
 * writes and edits give it). It is checked against the committed working copy before the
 * deletion is marked pending, so a refused deletion touches no disk, records no operation and
 * moves no workspace state or cursor. A deletion is an ordered operation with an explicit absent
 * state (never an empty file): the working copy, every rebuild, the clean verification copy and
 * the publication remove the path.
 */

const refused = (m: string) => new WorkspacePathError(m);

/** The revision a deletion's arguments carry, validated without touching any disk. */
export function deleteRequest(args: Record<string, unknown>): { revision: string } {
  const revision = args.revision;
  if (revision === undefined || revision === null)
    throw refused(
      'to delete a file, set revision to the revision of the file you read (from workspace_read, or the sha256 of your last workspace_write or workspace_edit of it); nothing was deleted',
    );
  if (typeof revision !== 'string' || !REVISION_PATTERN.test(revision))
    throw refused(
      'revision must be the file revision sha256:<64 lowercase hex characters> from workspace_read or from the last workspace_write or workspace_edit of the file; nothing was deleted',
    );
  return { revision };
}

/** The normalized relative path of a deletion (validated like every other path). */
export function deletePath(root: string, rel: unknown): string {
  return path.relative(root, safePath(root, rel)).split(path.sep).join('/');
}

/**
 * Whether a deletion of `rel` from `revision` holds for a file whose current revision is `current`
 * (null: no such file). Throws the refusal the model sees.
 */
export function deleteHolds(rel: string, revision: string, current: string | null): void {
  if (current === null)
    throw refused(
      `there is no file at ${rel.slice(0, 200)} to delete (no such file); nothing was deleted`,
    );
  if (current !== revision)
    throw refused(
      `the file changed since revision ${revision.slice(0, 19)}… (its revision is now ${current}); nothing was deleted. Read the file again and decide whether to delete it`,
    );
}

/**
 * The revision of the regular file at `rel` (null: nothing there). A directory, a link (at the
 * path or on the way to it) or any other non-regular file is refused: only one regular file is
 * ever deleted.
 */
export async function fileRevisionAt(root: string, rel: string): Promise<string | null> {
  const abs = safePath(root, rel);
  await assertNoSymlink(root, path.dirname(abs));
  const st = await lstat(abs).catch((e: unknown) => {
    const code = (e as { code?: string }).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw e;
  });
  if (!st) return null;
  if (st.isSymbolicLink()) throw refused('symlinks are not followed; nothing was deleted');
  if (st.isDirectory())
    throw refused(
      `${rel.slice(0, 200)} is a directory, not a regular file; workspace_delete deletes one file; nothing was deleted`,
    );
  if (!st.isFile())
    throw refused(`${rel.slice(0, 200)} is not a regular file; nothing was deleted`);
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
 * Checks a deletion against the working copy at `root` (which holds exactly the committed state)
 * before anything is marked pending or removed. Returns the normalized path and the revision the
 * file had.
 */
export async function checkDelete(
  root: string,
  rel: unknown,
  args: Record<string, unknown>,
): Promise<{ path: string; previous: string }> {
  const { revision } = deleteRequest(args);
  const p = deletePath(root, rel);
  deleteHolds(p, revision, await fileRevisionAt(root, p));
  return { path: p, previous: revision };
}

/**
 * Removes the regular file at `rel` and then every directory above it that the removal left
 * empty (git has no empty directories, so a rebuilt copy, a clean copy and the published tree
 * agree on what exists). Nothing at the path is not an error; anything but a regular file is
 * refused.
 */
export async function removeFile(root: string, rel: string): Promise<boolean> {
  const abs = safePath(root, rel);
  await assertNoSymlink(root, path.dirname(abs));
  const st = await lstat(abs).catch(() => null);
  if (!st) return false;
  if (!st.isFile()) throw refused(`${rel.slice(0, 200)} is not a regular file`);
  await unlink(abs);
  for (let d = path.dirname(abs); d.startsWith(root + path.sep); d = path.dirname(d)) {
    const left = await readdir(d).catch(() => null);
    if (left === null || left.length > 0) break;
    await rmdir(d).catch(() => undefined);
  }
  return true;
}
