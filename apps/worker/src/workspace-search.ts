import { createHash } from 'node:crypto';
import { encodedSize, wholeCharacters } from './read-window.js';
import { listFiles, normalizedPath, readBytes, WorkspacePathError } from './workspace.js';

/**
 * ADR-0151: a bounded, read-only literal search of the run's working copy (`workspace_search`).
 * The same code serves the platform worker and private pools; the platform re-checks a pool's
 * page with `searchProblem`.
 *
 * - The literal is exact text (case-sensitive, no patterns), 1 to SEARCH_LITERAL_MAX_BYTES bytes.
 * - The files searched are exactly the ones workspace_list gives for the directory (blocked
 *   metadata directories and symlinks excluded, sorted), read with the same path and symlink
 *   rules as workspace_read, in chunks: a match that spans two chunks is found once.
 * - Each call is bounded independently by the bytes it scans, the files it opens, the matches it
 *   returns and the encoded size of what it returns, also when nothing matches. Whether the
 *   search covered every file is said (`exhaustive`); otherwise `nextCursor` continues it.
 * - A file that is not UTF-8 text (or holds NUL) is skipped from the first chunk that shows it.
 * - The continuation is bound to the run, the directory, the literal and the committed workspace
 *   state: a write in between, or another run's, directory's or literal's cursor, is refused.
 * - Offsets are byte offsets of the file as stored (a byte-order mark included), the ones
 *   workspace_edit's `start` takes.
 */
export const SEARCH_LITERAL_MAX_BYTES = 200;
/** Bytes of file content one call reads at most (context and chunk overlap aside). */
export const SEARCH_SCAN_BYTES = 4_000_000;
/** Files one call opens at most. */
export const SEARCH_MAX_FILES = 2_000;
/** Matches one call returns at most. */
export const SEARCH_MAX_MATCHES = 50;
/** Longest model-facing encoding of the returned matches (paths and excerpts, bytes). */
export const SEARCH_MAX_ENCODED = 32_768;
/** Bytes read from disk per chunk. */
export const SEARCH_CHUNK_BYTES = 65_536;
/** Bytes of context an excerpt shows on each side of a match (within its line). */
export const SEARCH_CONTEXT_BYTES = 80;

const CURSOR = /^ws1:[A-Za-z0-9_-]{1,2000}$/;
export const SEARCH_CURSOR_PATTERN = CURSOR;

export interface SearchBinding {
  runId: string;
  /** The committed workspace state (ADR-0127). */
  state: string;
}

export interface SearchRequest {
  literal: string;
  /** The normalized directory searched ('.' is the whole working copy). */
  dir: string;
  cursor: string | null;
}

export interface SearchMatch {
  path: string;
  /** Byte offset where the match begins in the file. */
  start: number;
  /** The match with a little of its line on each side. */
  excerpt: string;
}

export interface SearchPage {
  path: string;
  matches: SearchMatch[];
  /** Files this call read from. */
  filesScanned: number;
  /** Bytes of file content this call scanned. */
  bytesScanned: number;
  /** Files this call skipped as not UTF-8 text. */
  binaryFiles: number;
  /** True when the search (this call and the earlier pages) covered every file. */
  exhaustive: boolean;
  /** Pass as `cursor` (same literal and path) to continue; null when exhaustive. */
  nextCursor: string | null;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

const refusedCursor = (why: string) =>
  new WorkspacePathError(
    `${why}; call workspace_search again without a cursor to start the search from the beginning`,
  );

/** The normalized directory of a model-supplied path ('.' for the root). */
export const searchDir = (rel: unknown): string =>
  !present(rel) || rel === '.' ? '.' : normalizedPath('/aicos-workspace', rel);

/** The search request, validated without touching any disk (the model's input is untrusted). */
export function searchRequest(args: Record<string, unknown>): SearchRequest {
  const { literal } = args;
  if (typeof literal !== 'string' || literal.length === 0)
    throw new WorkspacePathError('literal must be the exact text to search for (not empty)');
  if (!literal.isWellFormed() || literal.includes('\0'))
    throw new WorkspacePathError('literal must be valid text without NUL characters');
  if (Buffer.byteLength(literal) > SEARCH_LITERAL_MAX_BYTES)
    throw new WorkspacePathError(`literal must be at most ${SEARCH_LITERAL_MAX_BYTES} bytes`);
  const dir = searchDir(args.path);
  if (!present(args.cursor)) return { literal, dir, cursor: null };
  if (typeof args.cursor !== 'string' || !CURSOR.test(args.cursor))
    throw refusedCursor('the cursor is not a workspace_search cursor');
  return { literal, dir, cursor: args.cursor };
}

interface CursorData {
  r: string;
  d: string;
  l: string;
  s: string;
  /** The file to continue in, and the byte position in it. */
  f: string;
  o: number;
}

const literalDigest = (literal: string) =>
  createHash('sha256').update(literal, 'utf8').digest('hex');

const encodeCursor = (c: CursorData) =>
  `ws1:${Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')}`;

/** Where a cursor continues, for this run, directory, literal and committed state. */
export function decodeSearchCursor(
  raw: unknown,
  req: { literal: string; dir: string },
  b: SearchBinding,
): { file: string; offset: number } {
  if (typeof raw !== 'string' || !CURSOR.test(raw))
    throw refusedCursor('the cursor is not a workspace_search cursor');
  let c: CursorData;
  try {
    c = JSON.parse(Buffer.from(raw.slice(4), 'base64url').toString('utf8')) as CursorData;
  } catch {
    throw refusedCursor('the cursor is not a workspace_search cursor');
  }
  if (
    typeof c?.r !== 'string' ||
    typeof c.d !== 'string' ||
    typeof c.l !== 'string' ||
    typeof c.s !== 'string' ||
    typeof c.f !== 'string' ||
    typeof c.o !== 'number' ||
    !Number.isSafeInteger(c.o) ||
    c.o < 0
  )
    throw refusedCursor('the cursor is not a workspace_search cursor');
  if (c.r !== b.runId) throw refusedCursor('the cursor belongs to another run');
  if (c.d !== req.dir)
    throw refusedCursor(`the cursor continues a search of ${c.d.slice(0, 80)}, not ${req.dir}`);
  if (c.l !== literalDigest(req.literal))
    throw refusedCursor('the cursor continues a search for another literal');
  if (c.s !== b.state)
    throw refusedCursor('the working copy changed since this search began (a file was written)');
  return { file: c.f, offset: c.o };
}

const continuationByte = (b: number | undefined) => b !== undefined && (b & 0xc0) === 0x80;
const NEWLINE = 0x0a;

/** The excerpt of a match at `at` (window index) of `len` bytes: within its line, whole chars. */
function excerptOf(win: Buffer, at: number, len: number): string {
  let from = at;
  while (from > 0 && at - from < SEARCH_CONTEXT_BYTES && win[from - 1] !== NEWLINE) from--;
  while (from < at && continuationByte(win[from])) from++;
  let to = at + len;
  while (to < win.length && to - (at + len) < SEARCH_CONTEXT_BYTES && win[to] !== NEWLINE) to++;
  to = at + len + wholeCharacters(win.subarray(at + len, to));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      win.subarray(from, to),
    );
  } catch {
    // The context reaches past the validated chunk into bytes that are not text: the match only.
    return new TextDecoder('utf-8', { ignoreBOM: true }).decode(win.subarray(at, at + len));
  }
}

/** Model-facing encoded size of a match (its JSON object as `escapeJson` writes it). */
const matchSize = (m: SearchMatch) =>
  encodedSize(m.path) + encodedSize(m.excerpt) + String(m.start).length + 36;

/** One page of a literal search (ADR-0151). */
export async function searchWorkspace(
  root: string,
  req: SearchRequest,
  b: SearchBinding,
): Promise<SearchPage> {
  const resume = req.cursor === null ? null : decodeSearchCursor(req.cursor, req, b);
  const files = await listFiles(root, req.dir).catch((e: unknown) => {
    if ((e as { code?: string }).code === 'ENOTDIR')
      throw new WorkspacePathError(`${req.dir.slice(0, 80)} is not a directory; give a directory`);
    throw e;
  });
  const literal = Buffer.from(req.literal, 'utf8');
  const overlap = literal.length - 1;
  let i = resume ? files.findIndex((f) => f >= resume.file) : 0;
  if (i < 0) i = files.length;
  let offset = resume && files[i] === resume.file ? resume.offset : 0;
  const matches: SearchMatch[] = [];
  let encoded = 0;
  let scanned = 0;
  let opened = 0;
  let binaryFiles = 0;
  const page = (next: { file: string; offset: number } | null): SearchPage => ({
    path: req.dir,
    matches,
    filesScanned: opened,
    bytesScanned: scanned,
    binaryFiles,
    exhaustive: next === null,
    nextCursor:
      next === null
        ? null
        : encodeCursor({
            r: b.runId,
            d: req.dir,
            l: literalDigest(req.literal),
            s: b.state,
            f: next.file,
            o: next.offset,
          }),
  });
  for (; i < files.length; i++, offset = 0) {
    const file = files[i];
    if (file === undefined) break;
    if (opened >= SEARCH_MAX_FILES) return page({ file, offset });
    opened++;
    // The decoder validates each newly scanned stretch; a stretch after a cursor may begin with
    // the continuation bytes of a character whose lead byte an earlier page already passed.
    let pos = offset;
    let first = true;
    for (;;) {
      const budget = SEARCH_SCAN_BYTES - scanned;
      // At least 4 bytes per stretch, so a stretch always holds a whole character.
      if (budget < 4) return page({ file, offset: pos });
      const n = Math.min(SEARCH_CHUNK_BYTES, budget);
      const ws = Math.max(0, pos - SEARCH_CONTEXT_BYTES);
      const { bytes: win, size } = await readBytes(
        root,
        file,
        ws,
        pos - ws + n + overlap + SEARCH_CONTEXT_BYTES,
      );
      if (pos >= size) break;
      const base = pos - ws;
      const fresh = win.subarray(base, base + n);
      const atEof = pos + fresh.length >= size;
      let end = atEof ? fresh.length : wholeCharacters(fresh);
      if (end === 0) end = fresh.length; // unreachable with chunks >= 4 bytes
      let lead = 0;
      if (first && pos > 0) while (lead < 3 && continuationByte(fresh[lead])) lead++;
      first = false;
      const stretch = fresh.subarray(lead, end);
      let text = true;
      try {
        new TextDecoder('utf-8', { fatal: true }).decode(stretch);
      } catch {
        text = false;
      }
      if (!text || stretch.includes(0)) {
        binaryFiles++;
        break;
      }
      for (
        let at = win.indexOf(literal, base);
        at >= 0 && at < base + end;
        at = win.indexOf(literal, at + 1)
      ) {
        const m = { path: file, start: ws + at, excerpt: excerptOf(win, at, literal.length) };
        const size = matchSize(m);
        if (encoded + size > SEARCH_MAX_ENCODED) {
          scanned += at - base;
          return page({ file, offset: m.start });
        }
        matches.push(m);
        encoded += size;
        if (matches.length >= SEARCH_MAX_MATCHES) {
          scanned += at - base + 1;
          return page({ file, offset: m.start + 1 });
        }
      }
      scanned += end;
      pos += end;
      if (pos >= size) break;
    }
  }
  return page(null);
}

/**
 * Checks a page a private worker returned against what was asked (ADR-0151): the asked
 * directory, matches inside it, in order after the cursor's position, within the match, scan
 * and output bounds, each excerpt holding the literal, and a continuation bound to this run,
 * directory, literal and state exactly when the search is not exhaustive. Returns the problem,
 * or null.
 */
export function searchProblem(
  page: {
    path: string;
    matches: SearchMatch[];
    filesScanned: number;
    bytesScanned: number;
    binaryFiles: number;
    exhaustive: boolean;
    next: string | null;
  },
  req: SearchRequest,
  b: SearchBinding,
): string | null {
  if (page.path !== req.dir) return 'a search of a different directory';
  let from: { file: string; offset: number } = { file: '', offset: 0 };
  try {
    if (req.cursor !== null) from = decodeSearchCursor(req.cursor, req, b);
  } catch {
    return 'a page for a cursor that is not valid for this search';
  }
  if (page.matches.length > SEARCH_MAX_MATCHES) return 'more matches than a page allows';
  if (page.filesScanned > SEARCH_MAX_FILES) return 'more files than a page allows';
  if (page.binaryFiles > page.filesScanned) return 'more binary files than files scanned';
  if (page.bytesScanned > SEARCH_SCAN_BYTES) return 'more bytes scanned than a page allows';
  let encoded = 0;
  let prev = from;
  let first = true;
  for (const m of page.matches) {
    if (req.dir !== '.' && !m.path.startsWith(`${req.dir}/`))
      return 'a match outside the searched directory';
    const before =
      m.path < prev.file ||
      (m.path === prev.file && (first ? m.start < prev.offset : m.start <= prev.offset));
    if (before) return 'matches out of order or before the requested position';
    if (!m.excerpt.includes(req.literal)) return 'an excerpt without the literal';
    if (Buffer.byteLength(m.excerpt) > SEARCH_LITERAL_MAX_BYTES + 2 * SEARCH_CONTEXT_BYTES)
      return 'an excerpt longer than a match allows';
    encoded += matchSize(m);
    prev = { file: m.path, offset: m.start };
    first = false;
  }
  if (encoded > SEARCH_MAX_ENCODED) return 'matches larger than the response allows';
  if (page.exhaustive) return page.next === null ? null : 'a continuation after the last file';
  if (page.next === null) return 'no continuation before the last file';
  let next: { file: string; offset: number };
  try {
    next = decodeSearchCursor(page.next, req, b);
  } catch {
    return 'a continuation for another search';
  }
  if (next.file < prev.file || (next.file === prev.file && next.offset < prev.offset))
    return 'a continuation that does not follow the page';
  if (page.matches.length === 0 && page.filesScanned === 0) return 'a page that does not advance';
  return null;
}

/** What TOOL_SUCCEEDED records about a search (never the excerpts or the literal). */
export const searchEvent = (p: SearchPage, literal: string): Record<string, unknown> => ({
  path: p.path,
  literalSha256: `sha256:${literalDigest(literal)}`,
  matches: p.matches.length,
  filesScanned: p.filesScanned,
  bytesScanned: p.bytesScanned,
  binaryFiles: p.binaryFiles,
  exhaustive: p.exhaustive,
});
