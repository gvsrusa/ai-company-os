import { mkdtemp, symlink, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { listFiles, readText, safePath, WorkspacePathError, writeText } from './workspace.js';
import { dockerArgs } from './sandbox.js';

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

describe('sandbox flags', () => {
  it('always isolates network, filesystem, user and capabilities', () => {
    const args = dockerArgs('n', { workspaceDir: '/w', argv: ['node', '--test'] });
    for (const flag of [
      ['--network', 'none'],
      ['--user', '1000:1000'],
      ['--cap-drop', 'ALL'],
      ['--security-opt', 'no-new-privileges'],
      ['--pids-limit', '128'],
    ]) {
      const i = args.indexOf(flag[0]!);
      expect(args[i + 1]).toBe(flag[1]);
    }
    expect(args).toContain('--read-only');
    expect(args.filter((a) => a === '-v')).toHaveLength(1);
    expect(args.join(' ')).not.toMatch(/docker\.sock|--privileged/);
  });
});
