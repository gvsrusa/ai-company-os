import { chmod, link, mkdtemp, stat, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  extractTarball,
  listFiles,
  readText,
  safePath,
  WorkspacePathError,
  writeText,
} from './workspace.js';

describe('workspace path safety', () => {
  const root = '/tmp/ws-root';
  it('accepts normal relative paths', () => {
    expect(safePath(root, 'src/money.js')).toBe('/tmp/ws-root/src/money.js');
    expect(safePath(root, './test/a.test.js')).toBe('/tmp/ws-root/test/a.test.js');
  });
  it.each([
    '../etc/passwd',
    '/etc/passwd',
    'src/../../x',
    '.git/config',
    'a/.git/hooks/pre-commit',
    '.github/workflows/ci.yml',
    'node_modules/x/index.js',
    '',
    '.',
    'a\\b',
    'a\0b',
  ])('rejects %j', (p) => {
    expect(() => safePath(root, p)).toThrow(WorkspacePathError);
  });
  it('rejects non-string paths', () => {
    expect(() => safePath(root, 42)).toThrow(WorkspacePathError);
  });
  it('refuses to read or write through symlinks', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ws-test-'));
    await mkdir(path.join(dir, 'src'));
    await writeFile(path.join(dir, 'src', 'a.js'), 'x');
    await symlink('/etc', path.join(dir, 'link'));
    await expect(readText(dir, 'link/hosts')).rejects.toThrow(WorkspacePathError);
    await expect(writeText(dir, 'link/evil', 'x')).rejects.toThrow(WorkspacePathError);
    expect(await listFiles(dir)).toEqual(['src/a.js']);
    expect(await writeText(dir, 'src/b.js', 'ok')).toBe('src/b.js');
    expect(await readText(dir, 'src/b.js')).toBe('ok');
  });
});

describe('repository archive extraction', () => {
  const pack = async (withLink?: 'symbolic' | 'hard') => {
    const src = await mkdtemp(path.join(tmpdir(), 'tarsrc-'));
    await mkdir(path.join(src, 'repo-abc'));
    await writeFile(path.join(src, 'repo-abc', 'index.js'), 'export {};');
    await chmod(path.join(src, 'repo-abc', 'index.js'), 0o755);
    if (withLink === 'symbolic') await symlink('index.js', path.join(src, 'repo-abc', 'alias'));
    if (withLink === 'hard')
      await link(path.join(src, 'repo-abc', 'index.js'), path.join(src, 'repo-abc', 'alias'));
    const out = path.join(src, 'a.tgz');
    execFileSync('tar', ['-czf', out, '-C', src, 'repo-abc']);
    return new Uint8Array(readFileSync(out));
  };
  it('extracts a plain archive, stripping the top-level directory', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ws-'));
    await writeFile(path.join(dir, 'stale'), 'old bytes');
    const archive = await pack();
    const extraction = extractTarball(dir, archive);
    archive.fill(0);
    await extraction;
    expect(await listFiles(dir)).toEqual(['index.js']);
    expect((await stat(path.join(dir, 'index.js'))).mode & 0o700).toBe(0o700);
  });
  it.each(['symbolic', 'hard'] as const)(
    'preserves the existing workspace on a %s link',
    async (kind) => {
      const dir = await mkdtemp(path.join(tmpdir(), 'ws-'));
      await writeFile(path.join(dir, 'existing'), 'keep');
      await expect(extractTarball(dir, await pack(kind))).rejects.toBeInstanceOf(
        WorkspacePathError,
      );
      expect(await listFiles(dir)).toEqual(['existing']);
    },
  );
  it('preserves the existing workspace when the gzip trailer is incomplete', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ws-'));
    await writeFile(path.join(dir, 'existing'), 'keep');
    const archive = await pack();
    await expect(extractTarball(dir, archive.subarray(0, -6))).rejects.toThrow(/tar failed/);
    expect(await listFiles(dir)).toEqual(['existing']);
  });
});
