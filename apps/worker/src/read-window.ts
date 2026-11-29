import { fileRevision, REVISION_PATTERN } from './workspace-edit.js';
import { MAX_FILE_BYTES, normalizedPath, readBytes, WorkspacePathError } from './workspace.js';

/**
 * ADR-0136: a bounded `workspace_read`. The agent asks for one page of a file (`maxBytes`, and
 * `cursor` for the next page); the result names the byte range it holds, the file's size,
 * whether it reaches the end of the file and the continuation. The same code serves the platform
 * worker and private pools, and the platform re-checks a pool's page with `windowProblem`.
 *
 * - At most `maxBytes` bytes are read from disk per page (never the whole file).
 * - Independently, the page's content encoded as the model sees it (JSON with `<`, `>`, `&`
 *   escaped, see `escapeJson`) stays within READ_WINDOW_MAX_ENCODED bytes, so a page of quotes,
 *   control characters or markup cannot grow the response several times over.
 * - A page never splits a UTF-8 character; a page that is not valid UTF-8 text (or holds NUL) is
 *   refused as binary, so binary input is never confused with (empty) text.
 * - The continuation is bound to the run, the normalized path, the committed workspace state and
 *   the byte position: a write in between, another run's or another path's cursor is refused.
 * - Offsets are byte offsets of the file as stored: a leading UTF-8 byte-order mark is content
 *   (U+FEFF at bytes 0-2), never dropped, so `end` and the continuation stay exact (ADR-0151).
 * - ADR-0151 (`revision`): the page also names the file's revision (SHA-256 of its bytes), the
 *   one workspace_edit checks, computed from the same bytes as the page in the same call (so
 *   bound to the same run, path and committed state). Files over MAX_FILE_BYTES (the most an
 *   edit changes) are never hashed: their revision is null.
 */
export const READ_WINDOW_MAX_BYTES = 65_536;
export const READ_WINDOW_MIN_BYTES = 64;
export const READ_WINDOW_DEFAULT_BYTES = 32_768;
/** Longest page content as the model receives it (escaped JSON string body, bytes). */
export const READ_WINDOW_MAX_ENCODED = 98_304;

const CURSOR = /^wr1:[A-Za-z0-9_-]{1,2000}$/;
export const READ_CURSOR_PATTERN = CURSOR;

export interface ReadBinding {
  runId: string;
  /** The committed workspace state (ADR-0127). */
  state: string;
}

export interface ReadRequest {
  cursor: string | null;
  maxBytes: number;
  /** ADR-0151: also give the file's revision (only where the run offers it). */
  revision?: boolean;
}

export interface ReadWindow {
  path: string;
  content: string;
  /** Byte offsets of the content in the file; `end` is exclusive. */
  start: number;
  end: number;
  /** The file's size in bytes. */
  size: number;
  /** True when `end` is the end of the file. */
  complete: boolean;
  /** Pass as `cursor` (with the same path) for the next page; null when complete. */
  nextCursor: string | null;
  /**
   * ADR-0151 (asked for with `revision`): the file's revision, or null when the file is larger
   * than an edit may change. Absent when not asked for.
   */
  revision?: string | null;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

/** True when the call asks for a bounded read (a page) rather than the whole file. */
export const isBoundedRead = (args: Record<string, unknown>): boolean =>
  present(args.cursor) || present(args.maxBytes);

const refusedCursor = (why: string) =>
  new WorkspacePathError(
    `${why}; call workspace_read again without a cursor to start from the beginning of the file`,
  );

/** The page request of a bounded read, validated (the model's arguments are untrusted). */
export function readRequest(args: Record<string, unknown>): ReadRequest {
  let maxBytes = READ_WINDOW_DEFAULT_BYTES;
  if (present(args.maxBytes)) {
    const m = args.maxBytes;
    if (
      typeof m !== 'number' ||
      !Number.isInteger(m) ||
      m < READ_WINDOW_MIN_BYTES ||
      m > READ_WINDOW_MAX_BYTES
    )
      throw new WorkspacePathError(
        `maxBytes must be a whole number from ${READ_WINDOW_MIN_BYTES} to ${READ_WINDOW_MAX_BYTES}`,
      );
    maxBytes = m;
  }
  let revision = false;
  if (args.revision !== undefined && args.revision !== null) {
    if (typeof args.revision !== 'boolean')
      throw new WorkspacePathError('revision must be true or false');
    revision = args.revision;
  }
  const extra = revision ? { revision: true } : {};
  if (!present(args.cursor)) return { cursor: null, maxBytes, ...extra };
  if (typeof args.cursor !== 'string' || !CURSOR.test(args.cursor))
    throw refusedCursor('the cursor is not a workspace_read cursor');
  return { cursor: args.cursor, maxBytes, ...extra };
}

interface CursorData {
  r: string;
  p: string;
  s: string;
  o: number;
}

export const encodeReadCursor = (c: CursorData) =>
  `wr1:${Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')}`;

/** The byte position a cursor continues from, for this run, path and committed state. */
export function decodeReadCursor(raw: unknown, rel: string, b: ReadBinding): number {
  if (typeof raw !== 'string' || !CURSOR.test(raw))
    throw refusedCursor('the cursor is not a workspace_read cursor');
  let c: CursorData;
  try {
    c = JSON.parse(Buffer.from(raw.slice(4), 'base64url').toString('utf8')) as CursorData;
  } catch {
    throw refusedCursor('the cursor is not a workspace_read cursor');
  }
  if (
    typeof c?.r !== 'string' ||
    typeof c.p !== 'string' ||
    typeof c.s !== 'string' ||
    typeof c.o !== 'number' ||
    !Number.isSafeInteger(c.o) ||
    c.o < 0
  )
    throw refusedCursor('the cursor is not a workspace_read cursor');
  if (c.r !== b.runId) throw refusedCursor('the cursor belongs to another run');
  if (c.p !== rel)
    throw refusedCursor(`the cursor continues ${c.p.slice(0, 80)}, not ${rel.slice(0, 80)}`);
  if (c.s !== b.state)
    throw refusedCursor('the working copy changed since this read began (a file was written)');
  return c.o;
}

/** The normalized path of a model-supplied path, validated without touching any disk. */
export const readPath = (rel: unknown): string => normalizedPath('/aicos-workspace', rel);

/** Bytes a code point takes in the model-facing encoding (`escapeJson` of a string). */
function encodedLength(cp: number): number {
  if (cp === 0x22 || cp === 0x5c) return 2; // \" \\
  if (cp === 0x08 || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d) return 2;
  if (cp < 0x20) return 6; // \u00XX
  if (cp === 0x3c || cp === 0x3e || cp === 0x26) return 6; // < > & as \u escapes
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

/** The model-facing encoded size of a page's content (for checks and tests). */
export function encodedSize(text: string): number {
  let n = 0;
  for (const ch of text) n += encodedLength(ch.codePointAt(0) ?? 0);
  return n;
}

const continuation = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;

/** Length of `bytes` without a character cut off at the end (`bytes` does not reach EOF). */
export function wholeCharacters(bytes: Buffer): number {
  const i = bytes.length;
  let back = 0;
  while (back < 3 && i - back - 1 >= 0 && continuation(bytes[i - back - 1])) back++;
  const lead = bytes[i - back - 1];
  if (lead === undefined) return i;
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  // The last character is complete when its lead byte has all its continuation bytes.
  return need === back + 1 ? i : i - back - 1;
}

const binary = (at: number) =>
  new WorkspacePathError(
    `the file is not UTF-8 text (binary content near byte ${at}); workspace_read returns text only`,
  );

/** One page of a file (ADR-0136). */
export async function readWindow(
  root: string,
  rel: unknown,
  b: ReadBinding,
  req: ReadRequest,
): Promise<ReadWindow> {
  const p = normalizedPath(root, rel);
  const start = req.cursor === null ? 0 : decodeReadCursor(req.cursor, p, b);
  const { bytes, size, sha256 } = await readBytes(
    root,
    p,
    start,
    req.maxBytes,
    req.revision ? { digestUpTo: MAX_FILE_BYTES } : {},
  );
  if (start > 0 && start < size && continuation(bytes[0]))
    throw refusedCursor('the cursor does not point at the start of a character');
  const atEof = start + bytes.length >= size;
  const usable = atEof ? bytes : bytes.subarray(0, wholeCharacters(bytes));
  let text: string;
  try {
    // ignoreBOM: a leading byte-order mark is returned as content, so offsets stay exact.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(usable);
  } catch {
    throw binary(start);
  }
  const nul = text.indexOf('\0');
  if (nul >= 0) throw binary(start + Buffer.byteLength(text.slice(0, nul)));
  // The encoded bound, independent of the disk bound: keep whole characters only.
  let encoded = 0;
  let chars = 0;
  for (const ch of text) {
    const n = encodedLength(ch.codePointAt(0) ?? 0);
    if (encoded + n > READ_WINDOW_MAX_ENCODED) break;
    encoded += n;
    chars += ch.length;
  }
  const content = text.slice(0, chars);
  const end = start + Buffer.byteLength(content, 'utf8');
  // Unreachable with READ_WINDOW_MIN_BYTES >= 4; never return a page that does not advance.
  if (end === start && start < size) throw new Error('a page did not advance');
  const complete = end >= size;
  return {
    path: p,
    content,
    start,
    end,
    size,
    complete,
    nextCursor: complete ? null : encodeReadCursor({ r: b.runId, p, s: b.state, o: end }),
    ...(req.revision ? { revision: sha256 ?? null } : {}),
  };
}

/**
 * Checks a page a private worker returned against what was asked (ADR-0136): the asked path, a
 * start at the cursor's position, a range within the file and the page size, content of exactly
 * that many bytes within the encoded bound, and a continuation bound to this run, path, state and
 * the page's end exactly when the file goes on. Returns the problem, or null.
 */
export function windowProblem(
  page: {
    path: string;
    content: string;
    start: number;
    end: number;
    size: number;
    complete: boolean;
    next: string | null;
    revision?: string | null | undefined;
  },
  rel: string,
  b: ReadBinding,
  req: ReadRequest,
): string | null {
  if (page.path !== rel) return 'a different file was read';
  // ADR-0151: a revision exactly when asked for: a digest for an editable file, null otherwise,
  // and the digest of the content itself when the page holds the whole file.
  if (!req.revision) {
    if (page.revision !== undefined) return 'a revision that was not asked for';
  } else if (page.revision === undefined) {
    return 'no revision; the private worker is older than this platform';
  } else if (page.size > MAX_FILE_BYTES) {
    if (page.revision !== null) return 'a revision for a file larger than an edit may change';
  } else if (page.revision === null || !REVISION_PATTERN.test(page.revision)) {
    return 'no revision for a file an edit may change';
  } else if (
    page.start === 0 &&
    page.end === page.size &&
    fileRevision(page.content) !== page.revision
  ) {
    return 'a revision that does not match the content';
  }
  let start: number;
  try {
    start = req.cursor === null ? 0 : decodeReadCursor(req.cursor, rel, b);
  } catch {
    return 'a page for a cursor that is not valid for this read';
  }
  if (page.start !== start) return 'a page that does not start at the requested position';
  if (!(page.start <= page.end && page.end <= page.size)) return 'a range outside the file';
  if (page.end - page.start > req.maxBytes) return 'more bytes than the page allows';
  if (Buffer.byteLength(page.content, 'utf8') !== page.end - page.start)
    return 'content that does not match its range';
  if (encodedSize(page.content) > READ_WINDOW_MAX_ENCODED)
    return 'content larger than the response allows';
  if (page.start < page.size && page.end === page.start) return 'a page that does not advance';
  if (page.complete !== (page.end === page.size)) return 'a completion flag that does not match';
  if (page.complete) return page.next === null ? null : 'a continuation after the end of the file';
  if (page.next === null) return 'no continuation before the end of the file';
  try {
    if (decodeReadCursor(page.next, rel, b) !== page.end)
      return 'a continuation that does not follow the page';
  } catch {
    return 'a continuation for another read';
  }
  return null;
}

/** What TOOL_SUCCEEDED records about a page (never its content). */
export const windowEvent = (w: ReadWindow): Record<string, unknown> => ({
  path: w.path,
  bytes: w.end - w.start,
  start: w.start,
  end: w.end,
  size: w.size,
  complete: w.complete,
});
