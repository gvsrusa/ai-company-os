import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProviderError } from './github.js';
import { LocalGitRepositoryService, parseLocalRepositoryUrl } from './local-git.js';
import { MAX_REPOSITORY_FILE_BYTES, repositoryPathProblem } from './repository-service.js';

/**
 * The local git adapter (ADR-0037) against real repositories made with the git CLI: reads at the
 * default branch head or a sha, refuses missing and oversized files, and never reads outside the
 * configured root (names, traversal, symlinks).
 */
const IDENTITY = [
  '-c',
  'user.name=Venkata Subbarao Gorantla',
  '-c',
  'user.email=gvsrusa@gmail.com',
  '-c',
  'commit.gpgsign=false',
];
let base: string;
let root: string;
let outside: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', [...IDENTITY, '-C', cwd, ...args], { encoding: 'utf8' }).trim();

function makeRepo(dir: string, files: Record<string, string>, branch = 'main'): string {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(join(dir, p, '..'), { recursive: true });
    writeFileSync(join(dir, p), c);
  }
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'initial');
  return git(dir, 'rev-parse', 'HEAD');
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'aicos-localgit-'));
  root = join(base, 'root');
  outside = join(base, 'outside');
  makeRepo(join(root, 'acme', 'orders'), {
    'api/openapi.json': '{"openapi":"3.1.0"}',
    'big.bin': 'x'.repeat(MAX_REPOSITORY_FILE_BYTES + 1),
  });
  makeRepo(join(outside, 'secret'), { 'passwd.json': '{"secret":true}' }, 'trunk');
  mkdirSync(join(root, 'evil'), { recursive: true });
  symlinkSync(join(outside, 'secret'), join(root, 'evil', 'link'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('LocalGitRepositoryService', () => {
  it('reads repository info and files at the default branch head and at a sha', async () => {
    const svc = new LocalGitRepositoryService(root);
    expect(svc.capabilities()).toEqual(['read', 'compare']);
    const info = await svc.getRepository('acme', 'orders');
    expect(info).toMatchObject({ defaultBranch: 'main', owner: 'acme', name: 'orders' });
    expect(info.headSha).toMatch(/^[0-9a-f]{40}$/);
    const f = await svc.getFile('acme', 'orders', 'api/openapi.json', 'main');
    expect(Buffer.from(f.content).toString('utf8')).toBe('{"openapi":"3.1.0"}');
    expect(f.size).toBe(19);
    expect(f.blobSha).toMatch(/^[0-9a-f]{40}$/);
    const at = await svc.getFile('acme', 'orders', 'api/openapi.json', info.headSha);
    expect(at.blobSha).toBe(f.blobSha);
    const head = await svc.getFile('acme', 'orders', 'api/openapi.json');
    expect(head.blobSha).toBe(f.blobSha);
  });

  it('answers 404 for missing repositories, files and refs, and 413 over 1 MB', async () => {
    const svc = new LocalGitRepositoryService(root);
    const status = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => (e instanceof ProviderError ? e.status : String(e)),
      );
    expect(await status(svc.getRepository('acme', 'nope'))).toBe(404);
    expect(await status(svc.getFile('acme', 'orders', 'api/missing.json', 'main'))).toBe(404);
    expect(await status(svc.getFile('acme', 'orders', 'api/openapi.json', 'no-branch'))).toBe(404);
    expect(await status(svc.getFile('acme', 'orders', 'api', 'main'))).toBe(404);
    expect(await status(svc.getFile('acme', 'orders', 'big.bin', 'main'))).toBe(413);
    expect(await status(svc.openPullRequest())).toBe(501);
    expect(await status(svc.mergePullRequest())).toBe(501);
  });

  it('never reads outside the root: names, traversal, option injection and symlinks', async () => {
    const svc = new LocalGitRepositoryService(root);
    const status = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => (e instanceof ProviderError ? e.status : String(e)),
      );
    expect(await status(svc.getRepository('..', 'outside'))).toBe(400);
    expect(await status(svc.getRepository('acme', '..'))).toBe(400);
    expect(await status(svc.getRepository('acme', '.'))).toBe(400);
    expect(await status(svc.downloadTarball())).toBe(501);
    expect(await status(svc.getRepository('evil', 'link'))).toBe(404);
    expect(await status(svc.getFile('evil', 'link', 'passwd.json', 'trunk'))).toBe(404);
    expect(await status(svc.getFile('acme', 'orders', '../../outside/x', 'main'))).toBe(400);
    expect(await status(svc.getFile('acme', 'orders', '/etc/passwd', 'main'))).toBe(400);
    expect(await status(svc.getFile('acme', 'orders', 'api/openapi.json', '--output=/tmp/x'))).toBe(
      400,
    );
    expect(await status(svc.getFile('acme', 'orders', 'api/openapi.json', 'a..b'))).toBe(400);
  });

  it('parses only file://<root>/<owner>/<name> URLs', () => {
    expect(parseLocalRepositoryUrl(`file://${root}/acme/orders`, root)).toEqual({
      owner: 'acme',
      name: 'orders',
    });
    expect(parseLocalRepositoryUrl(`file://${root}/acme/orders.git/`, root)).toEqual({
      owner: 'acme',
      name: 'orders',
    });
    expect(parseLocalRepositoryUrl(`file://${outside}/secret`, root)).toBeNull();
    expect(parseLocalRepositoryUrl(`file://${root}/acme/../../outside/secret`, root)).toBeNull();
    expect(parseLocalRepositoryUrl(`file://${root}/a/b/c`, root)).toBeNull();
    expect(parseLocalRepositoryUrl(`file://${root}/acme`, root)).toBeNull();
    expect(parseLocalRepositoryUrl(`https://github.com/acme/orders`, root)).toBeNull();
    expect(parseLocalRepositoryUrl(`file://${root}/acme/%2e%2e`, root)).toBeNull();
  });

  it('validates repository paths', () => {
    expect(repositoryPathProblem('api/openapi.json')).toBeNull();
    for (const bad of ['', '/a', 'a//b', 'a/../b', './a', 'a/.', '-x', 'a/-b', 'a\\b', 'a b'])
      expect(repositoryPathProblem(bad), bad).not.toBeNull();
  });

  it('compares commits: ahead, behind, identical, diverged; unknown commits are 404', async () => {
    const dir = join(root, 'acme', 'history');
    const c0 = makeRepo(dir, { 'a.txt': '0' });
    const commit = (file: string, text: string) => {
      writeFileSync(join(dir, file), text);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', `${file} ${text}`);
      return git(dir, 'rev-parse', 'HEAD');
    };
    const c1 = commit('a.txt', '1');
    const c2 = commit('a.txt', '2');
    git(dir, 'checkout', '-q', '-b', 'side', c0);
    const s1 = commit('b.txt', 'side');
    const svc = new LocalGitRepositoryService(root);
    const ahead = await svc.compareCommits('acme', 'history', c0, c2);
    expect(ahead).toEqual({
      status: 'ahead',
      aheadBy: 2,
      behindBy: 0,
      mergeBaseSha: c0,
      commits: [{ sha: c1 }, { sha: c2 }],
      truncated: false,
    });
    expect(await svc.compareCommits('acme', 'history', c2, c0)).toMatchObject({
      status: 'behind',
      aheadBy: 0,
      behindBy: 2,
      commits: [],
    });
    expect(await svc.compareCommits('acme', 'history', c1, c1)).toMatchObject({
      status: 'identical',
      commits: [],
    });
    expect(await svc.compareCommits('acme', 'history', c2, s1)).toMatchObject({
      status: 'diverged',
      aheadBy: 1,
      behindBy: 2,
      mergeBaseSha: c0,
      commits: [{ sha: s1 }],
    });
    await expect(svc.compareCommits('acme', 'history', c0, 'e'.repeat(40))).rejects.toMatchObject({
      status: 404,
    });
    await expect(svc.compareCommits('acme', 'history', 'main', c0)).rejects.toMatchObject({
      status: 400,
    });
  });
});
