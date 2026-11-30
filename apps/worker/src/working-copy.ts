import { createHash, randomUUID } from 'node:crypto';
import { access, lstat, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileRevisionAt, removeFile } from './workspace-delete.js';
import {
  checkWrite,
  extractTarball,
  LIST_PAGE_SIZE,
  listFiles,
  readText,
  WorkspacePathError,
  writeText,
} from './workspace.js';

/**
 * ADR-0127: the working copy is derived from durable records only. Its source of truth is the
 * prepared base commit plus the successful `workspace_write` artifacts in event order (the last
 * committed write to a path wins). What is on disk is trusted only while its sidecar says it
 * holds exactly the committed state; anything uncertain (an interrupted extraction, a write that
 * touched disk but never committed, a directory from before this change) is rebuilt in a fresh
 * directory that is exposed only once complete. Final verification never uses the working copy
 * at all: it runs in a clean copy built from the same inputs the publication is made from.
 */

const hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
export const contentSha = (content: string) => `sha256:${hex(content)}`;

/**
 * ADR-0164: one recorded operation on a path, in event order: its whole new content, or `null`
 * for a deletion (the explicit absent state; an empty file is `''`, other bytes and meaning).
 */
export interface FileOp {
  path: string;
  content: string | null;
}
/** The digest form of a FileOp: the content digest, or `null` for a deletion. */
export interface DigestOp {
  path: string;
  sha256: string | null;
}
/** The digest of an operation's content (null for a deletion). */
export const opSha = (content: string | null) => (content === null ? null : contentSha(content));

/**
 * ADR-0164: what the state chain hashes for a deleted path. It is not a `sha256:` digest, so no
 * content (the empty file included) can ever produce the same state as its absence.
 */
export const ABSENT = 'absent';

/** The committed state of a prepared working copy with no writes. */
export const initialState = (baseSha: string) => `sha256:${hex(`workspace ${baseSha}\n`)}`;
/**
 * The committed state after one more successful write (normalized path, content digest), or
 * ADR-0164 after a deletion of the path (`null`).
 */
export const nextState = (state: string, rel: string, sha256: string | null) =>
  `sha256:${hex(`${state}\n${rel}\0${sha256 ?? ABSENT}\n`)}`;
/** The committed state of a base commit plus its successful operations, in event order. */
export const stateOf = (baseSha: string, writes: readonly DigestOp[]) =>
  writes.reduce((s, w) => nextState(s, w.path, w.sha256), initialState(baseSha));

interface Sidecar {
  v: 1;
  state: string;
  /**
   * A write (or ADR-0164 deletion: `sha256` null) that may have touched disk; current only once
   * the run records it.
   */
  pending: { path: string; sha256: string | null; state: string } | null;
}

const STATE = /^sha256:[0-9a-f]{64}$/;
const sidecarPath = (dir: string) => `${dir}.state.json`;
const exists = (p: string) =>
  access(p).then(
    () => true,
    () => false,
  );

/** ADR-0164: a regular file is at `p` (a deleted path may have become a directory since). */
const isFile = (p: string) =>
  lstat(p).then(
    (st) => st.isFile() || st.isSymbolicLink(),
    () => false,
  );

async function readSidecar(dir: string): Promise<Sidecar | null> {
  try {
    const s = JSON.parse(await readFile(sidecarPath(dir), 'utf8')) as Sidecar;
    if (s.v !== 1 || typeof s.state !== 'string' || !STATE.test(s.state)) return null;
    if (s.pending !== null && (typeof s.pending !== 'object' || !STATE.test(s.pending.state)))
      return null;
    return s;
  } catch {
    return null;
  }
}

/** Written to a temporary file and renamed, so a crash never leaves a partial sidecar. */
async function writeSidecar(dir: string, s: Sidecar): Promise<void> {
  const tmp = `${sidecarPath(dir)}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify(s), { mode: 0o600 });
  await rename(tmp, sidecarPath(dir));
}

/**
 * True when `dir` holds exactly the committed `state`. A pending write that the run has since
 * recorded becomes current; one it has not recorded (the transaction never committed) makes the
 * copy uncertain, as does a missing or unreadable sidecar.
 */
export async function workingCopyCurrent(dir: string, state: string): Promise<boolean> {
  const s = await readSidecar(dir);
  if (!s || !(await exists(dir))) return false;
  if (s.pending) {
    if (s.pending.state !== state) return false;
    await writeSidecar(dir, { v: 1, state, pending: null });
    return true;
  }
  return s.state === state;
}

/** ADR-0132: the copy at `dir` is no longer trusted (the next job rebuilds it). */
export async function forgetWorkingCopy(dir: string): Promise<void> {
  await rm(sidecarPath(dir), { force: true });
}

/**
 * Validates a write and marks it pending before anything touches disk; returns the normalized
 * path. The caller writes the file next; the run's commit (or its absence) decides later.
 */
export async function beginWrite(dir: string, rel: unknown, content: unknown): Promise<string> {
  const p = await checkWrite(dir, rel, content);
  const s = await readSidecar(dir);
  if (!s) throw new WorkspacePathError('the working copy is not prepared');
  const sha256 = contentSha(content as string);
  await writeSidecar(dir, {
    v: 1,
    state: s.state,
    pending: { path: p, sha256, state: nextState(s.state, p, sha256) },
  });
  return p;
}

/**
 * ADR-0164: validates a deletion's path and marks it pending before anything touches disk. The
 * caller checks the precondition first (checkDelete) and removes the file next; the run's commit
 * (or its absence) decides later, as for a write.
 */
export async function beginDelete(dir: string, rel: string): Promise<void> {
  const s = await readSidecar(dir);
  if (!s) throw new WorkspacePathError('the working copy is not prepared');
  await writeSidecar(dir, {
    v: 1,
    state: s.state,
    pending: { path: rel, sha256: null, state: nextState(s.state, rel, null) },
  });
}

/**
 * The final content of each changed path: the last operation wins, first-write order kept.
 * ADR-0164: a path whose last operation deleted it is kept with `content: null`.
 */
export function finalFiles<T extends FileOp>(writes: readonly T[]): FileOp[] {
  const m = new Map<string, string | null>();
  for (const w of writes) m.set(w.path, w.content);
  return [...m].map(([p, content]) => ({ path: p, content }));
}

/** ADR-0164: the final operations that leave a file (a deletion's path is absent). */
export const writtenFiles = (files: readonly FileOp[]): { path: string; content: string }[] =>
  files.flatMap((f) => (f.content === null ? [] : [{ path: f.path, content: f.content }]));

/** Applies one operation to `into`: writes the content, or removes the file (ADR-0164). */
async function applyOp(into: string, op: FileOp): Promise<string> {
  if (op.content !== null) return writeText(into, op.path, op.content);
  await removeFile(into, op.path);
  return op.path;
}

/** Removes build and verification directories an interrupted attempt left behind. */
async function removeLeftovers(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  const prefix = `${path.basename(dir)}.`;
  const names = await readdir(parent).catch(() => [] as string[]);
  await Promise.all(
    names
      .filter((n) => n.startsWith(`${prefix}build-`) || n.startsWith(`${prefix}verify-`))
      .map((n) => rm(path.join(parent, n), { recursive: true, force: true })),
  );
}

/** Extracts the base and applies the writes in order into `into` (which must not be in use). */
async function build(
  into: string,
  baseSha: string,
  tarball: Uint8Array,
  writes: readonly FileOp[],
): Promise<string> {
  await extractTarball(into, tarball);
  let state = initialState(baseSha);
  for (const w of writes) {
    const rel = await applyOp(into, w);
    state = nextState(state, rel, opSha(w.content));
  }
  return state;
}

/**
 * Rebuilds the working copy at `dir` from the base archive and the recorded writes in a fresh
 * directory, and exposes it (rename) only once complete. Returns the state it holds.
 */
export async function materialize(
  dir: string,
  baseSha: string,
  tarball: Uint8Array,
  writes: readonly FileOp[],
): Promise<string> {
  await removeLeftovers(dir);
  const fresh = `${dir}.build-${randomUUID()}`;
  try {
    const state = await build(fresh, baseSha, tarball, writes);
    // The old copy is untrusted from here on: drop the sidecar first, then swap the directory.
    await rm(sidecarPath(dir), { force: true });
    await rm(dir, { recursive: true, force: true });
    await rename(fresh, dir);
    await writeSidecar(dir, { v: 1, state, pending: null });
    return state;
  } catch (e) {
    await rm(fresh, { recursive: true, force: true });
    throw e;
  }
}

// ------------------------------------------------------------ compact rebuild (ADR-0159)

/** What a compact rebuild's manifest says (pool-contract's CompactManifest, structurally). */
export interface CompactManifestData {
  v: 1;
  baseSha: string;
  state: string;
  /** ADR-0164: a deletion's digest is null. */
  history: DigestOp[];
  files: DigestOp[];
}

/** The last digest of each changed path, in first-write order (as finalFiles). */
const finalDigests = (history: readonly DigestOp[]) => {
  const m = new Map<string, string | null>();
  for (const w of history) m.set(w.path, w.sha256);
  return [...m].map(([p, sha256]) => ({ path: p, sha256 }));
};

/**
 * ADR-0159: the manifest of a compact rebuild from the run's ordered write history (path and
 * content digest of every recorded write): the state that history derives from the base, and
 * the final digest of each changed path.
 */
export function compactManifest(
  baseSha: string,
  history: readonly DigestOp[],
): CompactManifestData {
  return {
    v: 1,
    baseSha,
    state: stateOf(baseSha, history),
    history: history.map((w) => ({ path: w.path, sha256: w.sha256 })),
    files: finalDigests(history),
  };
}

/**
 * Checks a compact rebuild's manifest and final contents against the expected base and committed
 * state before anything is built: the history derives the state from the base, the manifest's
 * files are exactly the history's last write per path (first-write order), and each content
 * hashes to its digest. Returns the problem, or null.
 */
export function compactProblem(
  manifest: CompactManifestData,
  files: readonly FileOp[],
  expected: { baseSha: string; state: string },
): string | null {
  if (manifest.baseSha !== expected.baseSha) return 'the manifest names another base commit';
  if (manifest.state !== expected.state) return "the manifest is not for the run's committed state";
  if (stateOf(manifest.baseSha, manifest.history) !== manifest.state)
    return 'the manifest history does not derive its state';
  const want = finalDigests(manifest.history);
  if (
    want.length !== manifest.files.length ||
    want.some(
      (w, i) => w.path !== manifest.files[i]?.path || w.sha256 !== manifest.files[i]?.sha256,
    )
  )
    return "the manifest files are not the history's latest writes";
  if (
    files.length !== want.length ||
    files.some((f, i) => f.path !== want[i]?.path || opSha(f.content) !== want[i]?.sha256)
  )
    return 'the files do not match the manifest';
  return null;
}

/**
 * ADR-0159: rebuilds the working copy at `dir` from the base archive plus the final content of
 * each changed path, in a fresh directory. The rebuilt directory is checked to hold exactly the
 * manifest's bytes (each changed file read back and hashed) before it replaces the old copy, and
 * only then is it marked as holding the manifest's state (the state of the complete ordered
 * history, so cursors and later writes continue exactly as after a full replay).
 */
export async function materializeCompact(
  dir: string,
  tarball: Uint8Array,
  manifest: CompactManifestData,
  files: readonly FileOp[],
): Promise<string> {
  const problem = compactProblem(manifest, files, manifest);
  if (problem) throw new WorkspacePathError(problem);
  await removeLeftovers(dir);
  const fresh = `${dir}.build-${randomUUID()}`;
  try {
    await extractTarball(fresh, tarball);
    for (const f of files) await applyOp(fresh, f);
    for (const f of manifest.files) {
      // ADR-0164: a deleted path must be absent from the rebuilt copy.
      if (f.sha256 === null) {
        if (await isFile(path.join(fresh, f.path)))
          throw new WorkspacePathError(
            `the rebuilt copy still holds the deleted ${f.path.slice(0, 120)}`,
          );
        continue;
      }
      const back = await readFile(path.join(fresh, f.path));
      if (`sha256:${createHash('sha256').update(back).digest('hex')}` !== f.sha256)
        throw new WorkspacePathError(
          `the rebuilt ${f.path.slice(0, 120)} does not match the manifest`,
        );
    }
    await rm(sidecarPath(dir), { force: true });
    await rm(dir, { recursive: true, force: true });
    await rename(fresh, dir);
    await writeSidecar(dir, { v: 1, state: manifest.state, pending: null });
    return manifest.state;
  } catch (e) {
    await rm(fresh, { recursive: true, force: true });
    throw e;
  }
}

/** ADR-0164: a deletion the publication carries: the path and the digest of its base bytes. */
export interface PublishedDeletion {
  path: string;
  sha256: string;
}

/**
 * A clean verification copy (never the working copy): the base archive plus `files`. The caller
 * checks it holds exactly `files` and removes it when done.
 *
 * ADR-0164: a final deletion removes the path when the base commit holds it, and its base digest
 * is returned (`deleted`); a deletion of a path the base does not hold (created and deleted again
 * by the run) changes nothing and is left out of `changes`, the tree changes the publication
 * makes (a provider refuses to delete a path its base tree does not have). Both sides of a
 * private run derive this from the same base archive.
 */
export async function cleanCopy(
  dir: string,
  baseSha: string,
  tarball: Uint8Array,
  files: readonly FileOp[],
): Promise<{
  dir: string;
  remove: () => Promise<void>;
  changes: FileOp[];
  deleted: PublishedDeletion[];
  /**
   * ADR-0179: the written paths whose final content is exactly the base commit's bytes (a write
   * reverted to the original). Only these and the deletions left out of `changes` change nothing
   * against the base; the publication itself is unchanged by this list.
   */
  unchanged: string[];
}> {
  await removeLeftovers(dir);
  const at = `${dir}.verify-${randomUUID()}`;
  const remove = () => rm(at, { recursive: true, force: true });
  try {
    await extractTarball(at, tarball);
    const changes: FileOp[] = [];
    const deleted: PublishedDeletion[] = [];
    const unchanged: string[] = [];
    for (const f of files) {
      if (f.content !== null) {
        // A path the base cannot hold as a regular file (refused here) is a change; the write
        // below then refuses it as it always did.
        const base = await fileRevisionAt(at, f.path).catch(() => null);
        if (base !== null && base === contentSha(f.content)) unchanged.push(f.path);
        await writeText(at, f.path, f.content);
        changes.push(f);
        continue;
      }
      const base = await fileRevisionAt(at, f.path);
      if (base === null) continue;
      await removeFile(at, f.path);
      changes.push(f);
      deleted.push({ path: f.path, sha256: base });
    }
    // What the tests will see is what the publication is made from.
    for (const f of files)
      if (f.content === null) {
        if (await isFile(path.join(at, f.path)))
          throw new Error(`the verification copy still holds the deleted ${f.path}`);
      } else if ((await readText(at, f.path)) !== f.content)
        throw new Error(`the verification copy does not hold the recorded ${f.path}`);
    return { dir: at, remove, changes, deleted, unchanged };
  } catch (e) {
    await remove();
    throw e;
  }
}

/**
 * ADR-0179: the clean copy differs from its base commit: a written path holds other bytes than
 * the base, or a deletion removed a path the base holds. A write followed by a full revert, or a
 * file created and deleted again, is no change.
 */
export const holdsNetChange = (c: { changes: readonly FileOp[]; unchanged: readonly string[] }) =>
  c.changes.length > c.unchanged.length;

/** The cached base archive of a prepared working copy (written atomically). */
const tarballPath = (dir: string, baseSha: string) => `${dir}.base-${baseSha}.tgz`;

export async function cachedTarball(
  dir: string,
  baseSha: string,
  expectedSha256?: string,
): Promise<Uint8Array | null> {
  const bytes = await readFile(tarballPath(dir, baseSha)).catch(() => null);
  if (!bytes) return null;
  if (
    expectedSha256 &&
    `sha256:${createHash('sha256').update(bytes).digest('hex')}` !== expectedSha256
  )
    return null;
  return bytes;
}

export async function cacheTarball(dir: string, baseSha: string, tarball: Uint8Array) {
  const tmp = `${tarballPath(dir, baseSha)}.${randomUUID()}`;
  await writeFile(tmp, tarball, { mode: 0o600 });
  await rename(tmp, tarballPath(dir, baseSha));
}

// ------------------------------------------------------------------ paged listing (ADR-0127)

/** A continuation of a workspace_list: opaque to the model, bound to run, directory and state. */
const CURSOR = /^wl1:[A-Za-z0-9_-]{1,2000}$/;
export const CURSOR_PATTERN = CURSOR;

interface CursorData {
  r: string;
  p: string;
  s: string;
  a: string;
}

export interface ListingBinding {
  runId: string;
  state: string;
}

export const encodeCursor = (c: CursorData) =>
  `wl1:${Buffer.from(JSON.stringify(c), 'utf8').toString('base64url')}`;

const refused = (why: string) =>
  new WorkspacePathError(
    `${why}; call workspace_list again without a cursor to start a fresh listing`,
  );

/** The requested directory, normalized ('.' for the root). */
export function listingDir(raw: unknown): string {
  if (raw === undefined || raw === null || raw === '' || raw === '.') return '.';
  if (typeof raw !== 'string') throw new WorkspacePathError('path must be a string');
  const n = path.posix.normalize(raw).replace(/\/+$/, '');
  return n === '' ? '.' : n;
}

/** Decodes a cursor for this run, directory and committed state, or refuses it. */
export function decodeCursor(raw: unknown, dir: string, b: ListingBinding): string {
  if (typeof raw !== 'string' || !CURSOR.test(raw))
    throw refused('the cursor is not a workspace_list cursor');
  let c: CursorData;
  try {
    c = JSON.parse(Buffer.from(raw.slice(4), 'base64url').toString('utf8')) as CursorData;
  } catch {
    throw refused('the cursor is not a workspace_list cursor');
  }
  if (
    typeof c?.a !== 'string' ||
    typeof c.p !== 'string' ||
    typeof c.r !== 'string' ||
    typeof c.s !== 'string'
  )
    throw refused('the cursor is not a workspace_list cursor');
  if (c.r !== b.runId) throw refused('the cursor belongs to another run');
  if (c.p !== dir)
    throw refused(`the cursor continues a listing of ${c.p.slice(0, 80)}, not ${dir.slice(0, 80)}`);
  if (c.s !== b.state)
    throw refused('the working copy changed since this listing began (a file was written)');
  return c.a;
}

export interface ListingPage {
  path: string;
  files: string[];
  /** Eligible files under the directory in total (all pages). */
  total: number;
  complete: boolean;
  /** Pass as `cursor` to get the next page; null when complete. */
  nextCursor: string | null;
}

/**
 * One deterministic page: every eligible path is sorted first, then the page is the next
 * LIST_PAGE_SIZE paths after the cursor's position.
 */
export async function listingPage(
  root: string,
  b: ListingBinding,
  args: Record<string, unknown>,
): Promise<ListingPage> {
  const dir = listingDir(args.path);
  const hasCursor = args.cursor !== undefined && args.cursor !== null && args.cursor !== '';
  const after = hasCursor ? decodeCursor(args.cursor, dir, b) : null;
  const all = await listFiles(root, dir);
  let start = 0;
  if (after !== null) {
    start = all.findIndex((f) => f > after);
    if (start < 0) start = all.length;
  }
  const files = all.slice(start, start + LIST_PAGE_SIZE);
  const lastPath = files.at(-1);
  const complete = start + files.length >= all.length || lastPath === undefined;
  return {
    path: dir,
    files,
    total: all.length,
    complete,
    nextCursor: complete ? null : encodeCursor({ r: b.runId, p: dir, s: b.state, a: lastPath }),
  };
}

/**
 * Checks a page a private worker returned against what was asked (ADR-0127): sorted, unique,
 * inside the directory, after the cursor, at most one page, and a continuation bound to this
 * run, directory and state exactly when paths remain. Returns the problem, or null.
 */
export function pageProblem(
  page: { files: string[]; total: number; next: string | null },
  dir: string,
  b: ListingBinding,
  cursor: unknown,
): string | null {
  const f = page.files;
  if (f.length > LIST_PAGE_SIZE) return 'more than one page of paths';
  for (let i = 1; i < f.length; i++)
    if (!((f[i - 1] ?? '') < (f[i] ?? ''))) return 'paths not sorted or repeated';
  if (dir !== '.' && f.some((p) => !p.startsWith(`${dir}/`))) return 'a path outside the directory';
  const hasCursor = cursor !== undefined && cursor !== null && cursor !== '';
  let after: string | null;
  try {
    after = hasCursor ? decodeCursor(cursor, dir, b) : null;
  } catch {
    // The pool accepted a cursor this platform refuses.
    return 'a page for a cursor that is not valid for this listing';
  }
  const firstPath = f[0];
  if (after !== null && firstPath !== undefined && !(firstPath > after))
    return 'a page that does not follow the cursor';
  if (page.next === null) return null;
  if (f.length === 0) return 'a continuation after an empty page';
  try {
    if (decodeCursor(page.next, dir, b) !== f.at(-1))
      return 'a continuation that does not follow the page';
  } catch {
    return 'a continuation for another listing';
  }
  return null;
}
