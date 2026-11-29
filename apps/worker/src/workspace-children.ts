import type { Dir } from 'node:fs';
import { opendir as fsOpendir } from 'node:fs/promises';
import { searchDir } from './workspace-search.js';
import { assertNoSymlink, blockedPath, safePath, WorkspacePathError } from './workspace.js';

/**
 * ADR-0156: one page of a directory's immediate entries (`workspace_children`). A recursive
 * listing or search of a directory with more than LIST_SCAN_LIMIT files is refused; this lets an
 * agent see the directory's subdirectories and files and choose a real subtree to search.
 * The same code serves the platform worker and private pools; the platform re-checks a pool's
 * page with `childrenProblem`.
 *
 * - The directory is validated like every workspace path (relative, normalized, inside the
 *   working copy, outside VCS/CI metadata and dependencies, no symlink on the way).
 * - Entries are the directory's own children only: it is enumerated as a stream (never read
 *   whole), no descendant is opened or inspected, and an entry's type comes from the directory
 *   itself. Symlinks, blocked names (`.git`, `.github`, `node_modules`), entries that are neither
 *   a directory nor a regular file, and names no workspace tool would accept are left out.
 * - A page is the next CHILDREN_PAGE_SIZE names after the cursor's, sorted by UTF-16 code units
 *   (as workspace_list), kept in a bounded buffer while the directory streams past: memory is
 *   bounded by the page, not by the directory's width.
 * - The continuation is bound to the run, the directory and the committed workspace state: a
 *   write in between, or another run's or directory's cursor, is refused.
 */
export const CHILDREN_PAGE_SIZE = 500;

const CURSOR = /^wc1:[A-Za-z0-9_-]{1,2000}$/;
export const CHILDREN_CURSOR_PATTERN = CURSOR;
/** Longest entry name returned (a longer one could not be named in a tool path anyway). */
export const CHILDREN_NAME_MAX = 255;

export interface ChildrenBinding {
  runId: string;
  /** The committed workspace state (ADR-0127). */
  state: string;
}

export interface ChildrenRequest {
  /** The normalized directory ('.' is the working copy's root). */
  dir: string;
  cursor: string | null;
}

export interface ChildEntry {
  name: string;
  type: 'directory' | 'file';
}

export interface ChildrenPage {
  path: string;
  entries: ChildEntry[];
  /** True when this page reaches the directory's last entry. */
  complete: boolean;
  /** Pass as `cursor` (same path) for the next page; null when complete. */
  nextCursor: string | null;
}

const present = (v: unknown) => v !== undefined && v !== null && v !== '';

const refusedCursor = (why: string) =>
  new WorkspacePathError(
    `${why}; call workspace_children again without a cursor to list the directory from its start`,
  );

/** The request, validated without touching any disk (the model's input is untrusted). */
export function childrenRequest(args: Record<string, unknown>): ChildrenRequest {
  if (present(args.path) && typeof args.path !== 'string')
    throw new WorkspacePathError('path must be a relative directory');
  const dir = searchDir(args.path);
  if (!present(args.cursor)) return { dir, cursor: null };
  if (typeof args.cursor !== 'string' || !CURSOR.test(args.cursor))
    throw refusedCursor('the cursor is not a workspace_children cursor');
  return { dir, cursor: args.cursor };
}

interface CursorData {
  r: string;
  d: string;
  s: string;
  /** The last name of the previous page. */
  a: string;
}

const encodeCursor = (c: CursorData) =>
  `wc1:${Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')}`;

/** The name a cursor continues after, for this run, directory and committed state. */
export function decodeChildrenCursor(raw: unknown, dir: string, b: ChildrenBinding): string {
  if (typeof raw !== 'string' || !CURSOR.test(raw))
    throw refusedCursor('the cursor is not a workspace_children cursor');
  let c: CursorData;
  try {
    c = JSON.parse(Buffer.from(raw.slice(4), 'base64url').toString('utf8')) as CursorData;
  } catch {
    throw refusedCursor('the cursor is not a workspace_children cursor');
  }
  if (
    typeof c?.r !== 'string' ||
    typeof c.d !== 'string' ||
    typeof c.s !== 'string' ||
    typeof c.a !== 'string'
  )
    throw refusedCursor('the cursor is not a workspace_children cursor');
  if (c.r !== b.runId) throw refusedCursor('the cursor belongs to another run');
  if (c.d !== dir)
    throw refusedCursor(`the cursor continues a listing of ${c.d.slice(0, 80)}, not ${dir}`);
  if (c.s !== b.state)
    throw refusedCursor('the working copy changed since this listing began (a file was written)');
  return c.a;
}

const childPath = (dir: string, name: string) => (dir === '.' ? name : `${dir}/${name}`);

/** Whether a name is one entry every workspace tool would accept as part of a path. */
function usableName(dir: string, name: string): boolean {
  if (
    name.length === 0 ||
    name.length > CHILDREN_NAME_MAX ||
    name === '.' ||
    name === '..' ||
    name.includes('/') ||
    !name.isWellFormed()
  )
    return false;
  const rel = childPath(dir, name);
  if (blockedPath(rel)) return false;
  try {
    // The same rules (and normal form) a later workspace_read or workspace_search path meets.
    return searchDir(rel) === rel;
  } catch {
    return false;
  }
}

export interface ChildrenOptions {
  /** Opens a directory for streaming (tests instrument it to prove nothing else is opened). */
  opendir?: (abs: string) => Promise<Dir>;
}

/** The index at which `name` keeps `sorted` sorted (names are unique within a directory). */
function insertionIndex(sorted: ChildEntry[], name: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid]?.name ?? '') < name) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** One page of a directory's immediate entries (ADR-0156). */
export async function childrenPage(
  root: string,
  req: ChildrenRequest,
  b: ChildrenBinding,
  opts: ChildrenOptions = {},
): Promise<ChildrenPage> {
  const after = req.cursor === null ? null : decodeChildrenCursor(req.cursor, req.dir, b);
  const abs = req.dir === '.' ? root : safePath(root, req.dir);
  await assertNoSymlink(root, abs);
  const open = opts.opendir ?? ((p: string) => fsOpendir(p, { bufferSize: 64 }));
  let handle: Dir;
  try {
    handle = await open(abs);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === 'ENOTDIR')
      throw new WorkspacePathError(`${req.dir.slice(0, 80)} is not a directory; give a directory`);
    if (code === 'ENOENT')
      throw new WorkspacePathError(`no such file or directory: ${req.dir.slice(0, 80)}`);
    throw e;
  }
  // The smallest CHILDREN_PAGE_SIZE + 1 names after the cursor, sorted (one more than a page
  // says whether another page follows).
  const keep = CHILDREN_PAGE_SIZE + 1;
  const best: ChildEntry[] = [];
  for await (const e of handle) {
    if (after !== null && !(e.name > after)) continue;
    const last = best.at(-1);
    if (best.length >= keep && last && !(e.name < last.name)) continue;
    // A symlink, socket or device (or an entry the directory cannot type) is never listed.
    const type = e.isSymbolicLink()
      ? null
      : e.isDirectory()
        ? 'directory'
        : e.isFile()
          ? 'file'
          : null;
    if (type === null || !usableName(req.dir, e.name)) continue;
    best.splice(insertionIndex(best, e.name), 0, { name: e.name, type });
    if (best.length > keep) best.pop();
  }
  const entries = best.slice(0, CHILDREN_PAGE_SIZE);
  const complete = best.length <= CHILDREN_PAGE_SIZE;
  const lastName = entries.at(-1)?.name;
  return {
    path: req.dir,
    entries,
    complete,
    nextCursor:
      complete || lastName === undefined
        ? null
        : encodeCursor({ r: b.runId, d: req.dir, s: b.state, a: lastName }),
  };
}

/**
 * Checks a page a private worker returned against what was asked (ADR-0156): the asked
 * directory, at most one page of usable, unique names sorted after the cursor's, a continuation
 * bound to this run, directory and state (after the page's last name) exactly when the page is
 * not complete, and, for the range of names the page covers, every entry the run's recorded
 * files imply (`recorded`: their paths) with its type. Returns the problem, or null.
 */
export function childrenProblem(
  page: { path: string; entries: ChildEntry[]; next: string | null },
  req: ChildrenRequest,
  b: ChildrenBinding,
  recorded: readonly string[] = [],
): string | null {
  if (page.path !== req.dir) return 'a listing of a different directory';
  let after: string | null = null;
  try {
    if (req.cursor !== null) after = decodeChildrenCursor(req.cursor, req.dir, b);
  } catch {
    return 'a page for a cursor that is not valid for this listing';
  }
  const e = page.entries;
  if (e.length > CHILDREN_PAGE_SIZE) return 'more than one page of entries';
  for (const x of e) if (!usableName(req.dir, x.name)) return 'an entry no workspace path names';
  for (let i = 1; i < e.length; i++)
    if (!((e[i - 1]?.name ?? '') < (e[i]?.name ?? ''))) return 'entries not sorted or repeated';
  const first = e[0];
  if (after !== null && first && !(first.name > after))
    return 'a page that does not follow the cursor';
  const last = e.at(-1);
  if (page.next !== null) {
    if (!last) return 'a continuation after an empty page';
    try {
      if (decodeChildrenCursor(page.next, req.dir, b) !== last.name)
        return 'a continuation that does not follow the page';
    } catch {
      return 'a continuation for another listing';
    }
  }
  const complete = page.next === null;
  const listed = new Map(e.map((x) => [x.name, x.type]));
  const prefix = req.dir === '.' ? '' : `${req.dir}/`;
  for (const p of recorded) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const slash = rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    const type = slash < 0 ? 'file' : 'directory';
    const inRange =
      (after === null || name > after) && (complete || (last !== undefined && name <= last.name));
    if (inRange && listed.get(name) !== type)
      return "an entry the run's recorded files imply is missing or of another type";
  }
  return null;
}

/** What TOOL_SUCCEEDED records about a page (counts, never the names). */
export const childrenEvent = (p: ChildrenPage): Record<string, unknown> => ({
  path: p.path,
  entries: p.entries.length,
  directories: p.entries.filter((x) => x.type === 'directory').length,
  complete: p.complete,
});
