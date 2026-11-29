import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  gitBlobSha,
  inspectPublication,
  treeWithChangesSha,
  type CommitTree,
  type PublicationReader,
  type TreeEntry,
} from './publication-inspection.js';
import { ProviderError } from './github.js';
import type { BranchCommit, PullRequestInfo } from './repository-service.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.test',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.test',
    },
  }).trim();

function repo(files: Record<string, string>) {
  const d = mkdtempSync(join(tmpdir(), 'aicos-inspect-'));
  dirs.push(d);
  git(d, 'init', '-q', '-b', 'main');
  for (const [p, c] of Object.entries(files)) {
    mkdirSync(dirname(join(d, p)), { recursive: true });
    writeFileSync(join(d, p), c);
  }
  git(d, 'add', '-A');
  git(d, 'commit', '-q', '-m', 'base');
  return d;
}
/** The listing GitHub's recursive tree read gives, from real git. */
function listing(d: string, commit: string): CommitTree {
  const entries: TreeEntry[] = git(d, 'ls-tree', '-r', '-t', '--full-tree', commit)
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [meta, path] = l.split('\t') as [string, string];
      const [mode, type, sha] = meta.split(' ') as [string, TreeEntry['type'], string];
      return { path, mode, type, sha };
    });
  return { treeSha: git(d, 'rev-parse', `${commit}^{tree}`), entries, truncated: false };
}
/** The tree real git produces for the base with the changes written as regular files. */
function realTree(d: string, changes: { path: string; content: string | null }[]) {
  for (const c of changes) {
    if (c.content === null) {
      git(d, 'rm', '-q', '--cached', c.path);
      continue;
    }
    mkdirSync(dirname(join(d, c.path)), { recursive: true });
    writeFileSync(join(d, c.path), c.content);
    git(d, 'update-index', '--add', '--chmod=-x', c.path);
  }
  return git(d, 'write-tree');
}

describe('expected tree (local git object hashing, ADR-0167)', () => {
  it('blob ids match git hash-object', () => {
    const d = repo({ 'a.txt': 'x' });
    writeFileSync(join(d, 'h.txt'), 'héllo\n');
    expect(gitBlobSha('héllo\n')).toBe(git(d, 'hash-object', 'h.txt'));
    expect(gitBlobSha('')).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  });

  it('reproduces the tree git builds: changed, added, nested and new directories, executable and ordering edge cases', () => {
    const d = repo({
      'README.md': '# r\n',
      'src/a.ts': 'export const a = 1;\n',
      'src/a-b.ts': 'x\n',
      'src/a/b.ts': 'y\n',
      'src.ts': 'z\n',
      'bin/run.sh': '#!/bin/sh\n',
      'docs/deep/er/x.md': 'x\n',
    });
    git(d, 'update-index', '--chmod=+x', 'bin/run.sh');
    git(d, 'commit', '-q', '-m', 'exec');
    const base = listing(d, 'HEAD');
    const changes = [
      { path: 'src/a.ts', content: 'export const a = 2;\n' },
      { path: 'src/a/c.ts', content: 'new\n' },
      { path: 'lib/new/file.ts', content: 'brand new\n' },
      { path: 'docs/deep/er/x.md', content: 'changed\n' },
      { path: 'src.ts', content: 'z\n' },
    ];
    expect(treeWithChangesSha(base, changes)).toBe(realTree(d, changes));
    expect(treeWithChangesSha(base, [])).toBe(base.treeSha);
  });

  it('ADR-0164 deletions: the path goes, and a directory left empty goes with it', () => {
    const d = repo({ 'a.txt': 'a\n', 'only/one.ts': '1\n', 'src/x.ts': 'x\n', 'src/y.ts': 'y\n' });
    const base = listing(d, 'HEAD');
    const changes = [
      { path: 'only/one.ts', content: null },
      { path: 'src/x.ts', content: null },
      { path: 'src/z.ts', content: 'z\n' },
    ];
    expect(treeWithChangesSha(base, changes)).toBe(realTree(d, changes));
  });

  it('cannot be predicted from a truncated or inconsistent listing, or through a file', () => {
    const d = repo({ 'a.txt': 'x', 'src/b.ts': 'y' });
    const base = listing(d, 'HEAD');
    expect(treeWithChangesSha({ ...base, truncated: true }, [])).toBeNull();
    expect(treeWithChangesSha({ ...base, entries: base.entries.slice(1) }, [])).toBeNull();
    expect(treeWithChangesSha(base, [{ path: 'a.txt/x', content: '' }])).toBeNull();
    expect(treeWithChangesSha(base, [{ path: 'src', content: '' }])).toBeNull();
  });
});

describe('inspectPublication (reads only)', () => {
  const base = 'b'.repeat(40);
  const files = [{ path: 'a.txt', content: 'new\n' }];
  const baseTree: CommitTree = (() => {
    const d = repo({ 'a.txt': 'old\n' });
    return listing(d, 'HEAD');
  })();
  const want = treeWithChangesSha(baseTree, files) ?? '';
  const pr = (o: Partial<PullRequestInfo> = {}): PullRequestInfo => ({
    number: 7,
    url: 'https://github.com/acme/orders/pull/7',
    state: 'open',
    headBranch: 'aicos/run-x',
    headSha: 'c'.repeat(40),
    baseBranch: 'main',
    mergedAt: null,
    mergeCommitSha: null,
    ...o,
  });
  const reader = (
    head: BranchCommit | null | Error,
    prs: PullRequestInfo[] | Error,
    tree: CommitTree | Error = baseTree,
  ): PublicationReader & { calls: string[] } => {
    const calls: string[] = [];
    const v = <T>(x: T | Error) => (x instanceof Error ? Promise.reject(x) : Promise.resolve(x));
    return {
      calls,
      getBranchCommit: () => (calls.push('branch'), v(head)),
      listBranchPullRequests: () => (calls.push('pulls'), v(prs)),
      readCommitTree: () => (calls.push('tree'), v(tree)),
    };
  };
  const run = (r: PublicationReader) =>
    inspectPublication(r, 'acme', 'orders', {
      branch: 'aicos/run-x',
      baseSha: base,
      baseBranch: 'main',
      changes: files,
    });
  const good: BranchCommit = { sha: 'c'.repeat(40), treeSha: want, parents: [base] };

  it('classifies each observation exactly', async () => {
    expect(await run(reader(good, [pr()]))).toMatchObject({
      outcome: 'verified',
      comparison: { parent: 'match', tree: 'match', head: 'match', target: 'match' },
      observed: { pullRequest: { number: 7 }, pullRequests: 1 },
    });
    expect((await run(reader(good, []))).outcome).toBe('branch_without_pull_request');
    expect((await run(reader(null, []))).outcome).toBe('branch_missing');
    expect((await run(reader({ ...good, parents: ['d'.repeat(40)] }, [pr()]))).outcome).toBe(
      'branch_other_parent',
    );
    expect((await run(reader({ ...good, treeSha: 'e'.repeat(40) }, [pr()]))).outcome).toBe(
      'branch_other_tree',
    );
    expect((await run(reader(good, [pr({ headSha: 'f'.repeat(40) })]))).outcome).toBe(
      'pull_request_head_moved',
    );
    expect((await run(reader(good, [pr({ baseBranch: 'develop' })]))).outcome).toBe(
      'pull_request_retargeted',
    );
    expect((await run(reader(good, [pr({ state: 'closed' })]))).outcome).toBe(
      'pull_request_closed',
    );
    expect(
      (await run(reader(good, [pr({ url: 'https://github.com/evil/orders/pull/7' })]))).outcome,
    ).toBe('pull_request_other_repository');
    // A good one among bad ones is the publication.
    expect((await run(reader(good, [pr({ state: 'closed', number: 6 }), pr()]))).outcome).toBe(
      'verified',
    );
  });

  it('a timeout, a refusal or an incomplete answer leaves it unresolved', async () => {
    const timeout = new ProviderError('GitHub unreachable (TimeoutError)', 0, true);
    expect(await run(reader(timeout, []))).toMatchObject({
      outcome: 'provider_unavailable',
      detail: 'GitHub unreachable (TimeoutError)',
    });
    expect(
      (await run(reader(good, new ProviderError('GitHub returned 503', 503, true)))).outcome,
    ).toBe('provider_unavailable');
    expect(
      (await run(reader(good, [pr()], new ProviderError('malformed tree listing', 502, true))))
        .outcome,
    ).toBe('incomplete_response');
    expect((await run(reader(good, [pr()], { ...baseTree, truncated: true }))).outcome).toBe(
      'incomplete_response',
    );
    await expect(run(reader(new Error('bug'), []))).rejects.toThrow('bug');
  });
});
