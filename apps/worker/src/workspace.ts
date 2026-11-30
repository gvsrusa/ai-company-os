import { workspaceFileRevision } from '@aicos/backend-native';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Per-run working copy on the worker host. Paths from the model are untrusted: they must be
 * relative, normalized, inside the workspace, outside VCS/CI metadata, and never symlinks.
 */
export const MAX_FILE_BYTES = 200_000;
const ROOT = path.join(tmpdir(), 'aicos-workspaces');
/** ADR-0127: the most paths one workspace_list page returns. */
export const LIST_PAGE_SIZE = 500;
/** ADR-0127: a directory with more eligible files than this is refused (list a subdirectory). */
export const LIST_SCAN_LIMIT = 50_000;
const BLOCKED = /(^|\/)(\.git|\.github|node_modules)(\/|$)/;
/** Whether a relative path is inside VCS/CI metadata or dependencies (never listed or read). */
export const blockedPath = (rel: string): boolean => BLOCKED.test(rel);

export class WorkspacePathError extends Error {}

export const workspaceRoot = (): string => ROOT;

export function workspaceDir(runId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('invalid run id');
  return path.join(ROOT, runId);
}

/** Validates a model-supplied relative path and returns the absolute path inside `root`. */
export function safePath(root: string, rel: unknown): string {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 300)
    throw new WorkspacePathError('path must be 1-300 characters');
  if (rel.includes('\0') || rel.includes('\\') || path.posix.isAbsolute(rel))
    throw new WorkspacePathError('path must be relative');
  const norm = path.posix.normalize(rel);
  if (norm.startsWith('..') || norm === '.' || BLOCKED.test(norm))
    throw new WorkspacePathError(`path ${rel.slice(0, 80)} is not allowed`);
  const abs = path.resolve(root, norm);
  if (!abs.startsWith(root + path.sep)) throw new WorkspacePathError('path escapes the workspace');
  return abs;
}

/** The current revision of a regular file, read through pinned workspace directory handles. */
export async function revisionAt(
  root: string,
  rel: string,
  operation: 'write' | 'delete',
): Promise<string | null> {
  const name = path.relative(root, safePath(root, rel));
  const result = await workspaceFileRevision(root, name, rel.slice(0, 200), operation === 'delete');
  if (result.refusal) throw new WorkspacePathError(result.refusal);
  return result.revision ?? null;
}

/** Refuses a path inside `root` any component of which is a symlink. */
export async function assertNoSymlink(root: string, abs: string) {
  let p = abs;
  while (p.startsWith(root + path.sep)) {
    const st = await lstat(p).catch(() => null);
    if (st?.isSymbolicLink()) throw new WorkspacePathError('symlinks are not followed');
    p = path.dirname(p);
  }
}

/** Runs tar with the archive on stdin; resolves with stdout. */
function tar(args: string[], input: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const t = spawn('tar', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    t.stdout.on('data', (d: Buffer) => (out += d.toString()));
    t.stderr.on('data', (d: Buffer) => (err += d.toString()));
    t.on('error', reject);
    t.on('close', (code) =>
      code === 0 ? resolve(out) : reject(new Error(`tar failed: ${err.slice(0, 200)}`)),
    );
    t.stdin.end(Buffer.from(input));
  });
}

/**
 * Link members are refused before anything is written: a symlink followed by a member that
 * writes through it could escape the workspace during extraction. Workspace tools never follow
 * links, so repositories that need them cannot be worked on in the sandbox.
 */
export async function assertNoLinks(tarball: Uint8Array): Promise<void> {
  const listing = await tar(['-tvzf', '-'], tarball);
  const link = listing.split('\n').find((l) => l.startsWith('l') || l.startsWith('h'));
  if (link)
    throw new WorkspacePathError(
      'the repository archive contains symbolic or hard links, which the sandbox does not support',
    );
}

/**
 * Extracts into `dir` (emptied first). ADR-0127: callers extract into a fresh build directory and
 * expose it only once complete (working-copy.ts), so an interrupted extraction is never used.
 */
export async function extractTarball(dir: string, tarball: Uint8Array): Promise<void> {
  await assertNoLinks(tarball);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true, mode: 0o755 });
  await new Promise<void>((resolve, reject) => {
    // GitHub tarballs have one top-level directory; strip it. tar refuses absolute and `..` paths.
    const t = spawn(
      'tar',
      ['-xzf', '-', '-C', dir, '--strip-components=1', '--no-same-owner', '--no-same-permissions'],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );
    let err = '';
    t.stderr.on('data', (d: Buffer) => (err += d.toString()));
    t.on('error', reject);
    t.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`tar failed: ${err.slice(0, 200)}`)),
    );
    t.stdin.end(Buffer.from(tarball));
  });
}

/**
 * Every eligible file under `rel` (blocked metadata directories and symlinks excluded), sorted by
 * UTF-16 code units, so a page taken from it is deterministic (ADR-0127). The walk is never cut
 * off part-way: a directory with more than LIST_SCAN_LIMIT files is refused instead.
 */
export async function listFiles(
  root: string,
  rel = '.',
  limit: number = LIST_SCAN_LIMIT,
): Promise<string[]> {
  const start = rel === '.' ? root : safePath(root, rel);
  await assertNoSymlink(root, start);
  const out: string[] = [];
  async function walk(dir: string) {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      const r = path.relative(root, abs).split(path.sep).join('/');
      if (BLOCKED.test(r) || e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile()) out.push(r);
      if (out.length > limit)
        throw new WorkspacePathError(
          `${rel === '.' ? 'the working copy' : rel.slice(0, 80)} holds more than ${limit} files; list a subdirectory`,
        );
    }
  }
  await walk(start);
  return out.sort();
}

/** How many eligible files the working copy holds (recorded with WORKSPACE_PREPARED). */
export const countFiles = async (root: string): Promise<number> =>
  (await listFiles(root, '.', Number.POSITIVE_INFINITY)).length;

export async function readText(root: string, rel: unknown): Promise<string> {
  const abs = safePath(root, rel);
  await assertNoSymlink(root, abs);
  const buf = await readFile(abs);
  if (buf.byteLength > MAX_FILE_BYTES)
    throw new WorkspacePathError(
      `file is too large to read whole (${buf.byteLength} bytes, at most ${MAX_FILE_BYTES}); read it in parts with maxBytes and cursor`,
    );
  return buf.toString('utf8');
}

/** The normalized relative form of a model-supplied path (validated like every other path). */
export function normalizedPath(root: string, rel: unknown): string {
  return path.relative(root, safePath(root, rel)).split(path.sep).join('/');
}

/**
 * ADR-0136: at most `length` bytes of a regular file starting at byte `offset`, read from disk
 * without loading the rest of the file, with the file's size. Same path rules as readText.
 *
 * ADR-0151 (`digestUpTo`): also the SHA-256 revision of the file's bytes (`sha256:<hex>`), when
 * the file holds at most that many bytes (null when it is larger: it is never hashed). The page
 * is then cut from the same bytes the digest covers, read through the same open file.
 */
export async function readBytes(
  root: string,
  rel: unknown,
  offset: number,
  length: number,
  opts: { digestUpTo?: number } = {},
): Promise<{ bytes: Buffer; size: number; sha256?: string | null }> {
  const abs = safePath(root, rel);
  await assertNoSymlink(root, abs);
  // O_NOFOLLOW: a link swapped in after the check is refused by the kernel, never followed.
  const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW).catch((e: unknown) => {
    if ((e as { code?: string }).code === 'ELOOP')
      throw new WorkspacePathError('symlinks are not followed');
    throw e;
  });
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new WorkspacePathError('not a regular file');
    if (offset > st.size)
      throw new WorkspacePathError('the requested position is past the end of the file');
    if (opts.digestUpTo !== undefined) {
      if (st.size > opts.digestUpTo) {
        const page = await readRange(fh, offset, Math.max(0, Math.min(length, st.size - offset)));
        return { bytes: page, size: st.size, sha256: null };
      }
      const whole = await readRange(fh, 0, st.size);
      return {
        bytes: whole.subarray(
          Math.min(offset, whole.length),
          Math.min(offset + length, whole.length),
        ),
        size: whole.length,
        sha256: `sha256:${createHash('sha256').update(whole).digest('hex')}`,
      };
    }
    const bytes = await readRange(fh, offset, Math.max(0, Math.min(length, st.size - offset)));
    return { bytes, size: st.size };
  } finally {
    await fh.close();
  }
}

/** At most `want` bytes at `offset` of an open file (fewer at its end). */
async function readRange(
  fh: Awaited<ReturnType<typeof open>>,
  offset: number,
  want: number,
): Promise<Buffer> {
  const bytes = Buffer.alloc(want);
  let got = 0;
  while (got < want) {
    const { bytesRead } = await fh.read(bytes, got, want - got, offset + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return bytes.subarray(0, got);
}

/** Validates a write without touching disk; returns the normalized relative path (ADR-0127). */
export async function checkWrite(root: string, rel: unknown, content: unknown): Promise<string> {
  if (typeof content !== 'string') throw new WorkspacePathError('content must be text');
  if (Buffer.byteLength(content) > MAX_FILE_BYTES)
    throw new WorkspacePathError('content is too large');
  const abs = safePath(root, rel);
  await assertNoSymlink(root, path.dirname(abs));
  return path.relative(root, abs).split(path.sep).join('/');
}

export async function writeText(root: string, rel: unknown, content: unknown): Promise<string> {
  await checkWrite(root, rel, content);
  const abs = safePath(root, rel);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content as string, { encoding: 'utf8', mode: 0o644 });
  return path.relative(root, abs).split(path.sep).join('/');
}
