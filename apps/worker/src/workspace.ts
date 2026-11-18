import { spawn } from 'node:child_process';
import { lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/**
 * Per-run working copy on the worker host. Paths from the model are untrusted: they must be
 * relative, normalized, inside the workspace, outside VCS/CI metadata, and never symlinks.
 */
export const MAX_FILE_BYTES = 200_000;
const ROOT = path.join(tmpdir(), 'aicos-workspaces');
const BLOCKED = /(^|\/)(\.git|\.github|node_modules)(\/|$)/;

export class WorkspacePathError extends Error {}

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

async function assertNoSymlink(root: string, abs: string) {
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

export async function listFiles(root: string, rel = '.'): Promise<string[]> {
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
      if (out.length >= 500) return;
    }
  }
  await walk(start);
  return out.sort();
}

export async function readText(root: string, rel: unknown): Promise<string> {
  const abs = safePath(root, rel);
  await assertNoSymlink(root, abs);
  const buf = await readFile(abs);
  if (buf.byteLength > MAX_FILE_BYTES) throw new WorkspacePathError('file is too large to read');
  return buf.toString('utf8');
}

export async function writeText(root: string, rel: unknown, content: unknown): Promise<string> {
  if (typeof content !== 'string') throw new WorkspacePathError('content must be text');
  if (Buffer.byteLength(content) > MAX_FILE_BYTES)
    throw new WorkspacePathError('content is too large');
  const abs = safePath(root, rel);
  await assertNoSymlink(root, path.dirname(abs));
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, { encoding: 'utf8', mode: 0o644 });
  return path.relative(root, abs).split(path.sep).join('/');
}
