import { workspaceRevision, editWorkspaceText } from '@aicos/backend-native';
import { checkWrite, MAX_FILE_BYTES, readBytes, WorkspacePathError } from './workspace.js';

/**
 * ADR-0147: a targeted text replacement in one existing working-copy file (`workspace_edit`).
 * The same code serves the platform worker and private pools; the platform re-derives a pool's
 * edit from the run's records when it knows the file's content.
 *
 * The edit names the file revision it was made against (the SHA-256 of the file's bytes, given
 * by a whole-file read or by the last write or edit of the file), one exact existing text range
 * (`oldText`, and its byte offset `start` when it occurs more than once) and its replacement.
 * It is refused, before anything is written, when the revision is not the file's current one,
 * the offset falls inside a character, the text at the range is not `oldText`, or the edited
 * file would be over the write limit (or, on a private pool, would make the run's publication or
 * rebuild exceed the job limit). A refused edit changes nothing.
 */

export const REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** The revision of a file's content: the SHA-256 of its bytes (as artifacts record it). */
export const fileRevision = (b: Uint8Array | string): string =>
  workspaceRevision(
    typeof b === 'string' ? Buffer.from(b) : Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );

export interface EditRequest {
  revision: string;
  oldText: string;
  newText: string;
  /** Byte offset of oldText; null: it must occur exactly once. */
  start: number | null;
}

export interface EditResult {
  /** The edited file. */
  content: string;
  bytes: number;
  /** The revision of the edited file. */
  sha256: string;
  /** The revision the edit was made against. */
  revision: string;
  start: number;
  removedBytes: number;
  insertedBytes: number;
}

const refused = (m: string) => new WorkspacePathError(m);

/** The edit's arguments, validated without touching any disk (the model's input is untrusted). */
export function editRequest(args: Record<string, unknown>): EditRequest {
  const { revision, oldText, newText, start } = args;
  if (typeof revision !== 'string' || !REVISION_PATTERN.test(revision))
    throw refused(
      'revision must be the file revision sha256:<64 lowercase hex characters> from workspace_read (whole file) or from the last workspace_write or workspace_edit of the file',
    );
  if (typeof oldText !== 'string' || oldText.length === 0)
    throw refused('oldText must be the exact existing text to replace (not empty)');
  if (typeof newText !== 'string') throw refused('newText must be text (empty deletes oldText)');
  if (!oldText.isWellFormed() || !newText.isWellFormed())
    throw refused('oldText and newText must be valid Unicode text (no lone surrogates)');
  if (Buffer.byteLength(oldText) > MAX_FILE_BYTES || Buffer.byteLength(newText) > MAX_FILE_BYTES)
    throw refused(`oldText and newText are each at most ${MAX_FILE_BYTES} bytes`);
  if (oldText === newText) throw refused('newText is the same as oldText; nothing would change');
  let at: number | null = null;
  if (start !== undefined && start !== null) {
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < 0)
      throw refused('start must be a whole byte offset of at least 0');
    at = start;
  }
  return { revision, oldText, newText, start: at };
}

/**
 * The edited file, or a refusal (WorkspacePathError). `maxSerializedBytes`: on a private pool,
 * the most the edited content may take as a JSON string in the run's publication and rebuild
 * jobs (the platform computes it from the run's records).
 */
export function applyEdit(
  before: Buffer,
  req: EditRequest,
  limits: { maxBytes?: number; maxSerializedBytes?: number } = {},
): EditResult {
  try {
    return editWorkspaceText(
      before,
      req,
      limits.maxBytes ?? MAX_FILE_BYTES,
      limits.maxSerializedBytes,
    );
  } catch (err) {
    throw refused(err instanceof Error ? err.message : String(err));
  }
}

/** Reads the file an edit changes (path rules as a write; it must exist) and applies the edit. */
export async function editFile(
  root: string,
  rel: unknown,
  req: EditRequest,
  limits: { maxSerializedBytes?: number } = {},
): Promise<EditResult & { path: string }> {
  const p = await checkWrite(root, rel, '');
  const { bytes, size } = await readBytes(root, p, 0, MAX_FILE_BYTES + 1);
  if (size > MAX_FILE_BYTES)
    throw refused(
      `the file is too large to edit (${size} bytes, at most ${MAX_FILE_BYTES}); nothing was changed`,
    );
  return { path: p, ...applyEdit(bytes, req, limits) };
}
