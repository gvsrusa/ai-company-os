import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PullRequestInfo, RepositoryService } from '@aicos/integrations';
import { git, gitRoot, type GitRoot } from './git.js';

/**
 * TEST-ONLY stand-in for the GitHub API over a REAL git repository on disk (ADR-0074 tests):
 * archives are `git archive` of the asked commit, commits are real commits with the asked
 * parent on a real branch, so a test can check ancestry and file content of what a run
 * published. Pull requests are kept in memory; a test may move or close one.
 */
export interface PullRecord extends PullRequestInfo {
  title: string;
  body: string;
  draft: boolean;
}

export interface RepoStandIn {
  root: GitRoot;
  owner: string;
  name: string;
  dir: string;
  tokens: Set<string>;
  pulls: PullRecord[];
  tarballs: string[];
  commits: { branch: string; baseSha: string; sha: string; files: string[] }[];
  service(token: string): RepositoryService;
  /** Content of `path` at `ref` in the real repository. */
  show(ref: string, path: string): string;
  isAncestor(ancestor: string, of: string): boolean;
  remove(): void;
}

export function repoStandIn(
  owner: string,
  name: string,
  files: Record<string, string>,
): RepoStandIn {
  const root = gitRoot();
  root.create(owner, name, files);
  const dir = join(root.root, owner, name);
  const s: RepoStandIn = {
    root,
    owner,
    name,
    dir,
    tokens: new Set(),
    pulls: [],
    tarballs: [],
    commits: [],
    show: (ref, path) => git(dir, 'show', `${ref}:${path}`),
    isAncestor: (a, b) => {
      try {
        git(dir, 'merge-base', '--is-ancestor', a, b);
        return true;
      } catch {
        return false;
      }
    },
    remove: () => root.remove(),
    service(token) {
      s.tokens.add(token);
      const url = (n: number) => `https://github.com/${owner}/${name}/pull/${n}`;
      const head = () => git(dir, 'rev-parse', 'refs/heads/main');
      const pr = (n: number) => {
        const p = s.pulls.find((x) => x.number === n);
        if (!p) throw Object.assign(new Error('pull request not found'), { status: 404 });
        return { ...p };
      };
      return {
        provider: 'github',
        capabilities: () => ['read', 'write'],
        whoAmI: async () => ({ login: 'stand-in', scopes: [] }),
        getRepository: async () => ({
          providerRepoId: '1',
          owner,
          name,
          defaultBranch: 'main',
          visibility: 'private' as const,
          headSha: head(),
        }),
        downloadTarball: async (_o: string, _n: string, ref: string) => {
          s.tarballs.push(ref);
          return new Uint8Array(
            execFileSync('git', [
              '-C',
              dir,
              'archive',
              '--format=tar.gz',
              `--prefix=${name}-${ref.slice(0, 7)}/`,
              ref,
            ]),
          );
        },
        commitToNewBranch: async (
          _o: string,
          _n: string,
          branch: string,
          baseSha: string,
          message: string,
          changes: { path: string; content: string | null }[],
        ) => {
          const existing = (() => {
            try {
              return git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
            } catch {
              return '';
            }
          })();
          if (existing) return { sha: existing };
          const tmp = mkdtempSync(join(tmpdir(), 'aicos-standin-idx-'));
          const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
          const run = (args: string[], input?: string) =>
            execFileSync('git', ['-C', dir, ...args], {
              env,
              encoding: 'utf8',
              ...(input === undefined ? {} : { input }),
            }).trim();
          run(['read-tree', baseSha]);
          for (const c of changes) {
            // ADR-0164: a null content deletes the path; like GitHub, a path the base tree does
            // not hold cannot be deleted.
            if (c.content === null) {
              if (!run(['ls-files', '--', c.path]))
                throw Object.assign(new Error(`cannot delete ${c.path}: not in the base tree`), {
                  status: 422,
                });
              run(['update-index', '--force-remove', '--', c.path]);
              continue;
            }
            const blob = run(['hash-object', '-w', '--stdin'], c.content);
            run(['update-index', '--add', '--cacheinfo', `100644,${blob},${c.path}`]);
          }
          const tree = run(['write-tree']);
          const sha = run([
            '-c',
            'user.name=Venkata Subbarao Gorantla',
            '-c',
            'user.email=gvsrusa@gmail.com',
            'commit-tree',
            tree,
            '-p',
            baseSha,
            '-m',
            message,
          ]);
          run(['update-ref', `refs/heads/${branch}`, sha]);
          rmSync(tmp, { recursive: true, force: true });
          s.commits.push({ branch, baseSha, sha, files: changes.map((c) => c.path) });
          return { sha };
        },
        // ADR-0122: the branch's commit with its real tree and parents.
        getBranchCommit: async (_o: string, _n: string, branch: string) => {
          let sha: string;
          try {
            sha = git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
          } catch {
            return null;
          }
          if (!sha) return null;
          const parents = git(dir, 'rev-list', '--parents', '-n', '1', sha).split(' ').slice(1);
          return { sha, treeSha: git(dir, 'rev-parse', `${sha}^{tree}`), parents };
        },
        // ADR-0122: the tree commitToNewBranch would build, without moving any branch.
        treeWithChanges: async (
          _o: string,
          _n: string,
          baseSha: string,
          changes: { path: string; content: string | null }[],
        ) => {
          const tmp = mkdtempSync(join(tmpdir(), 'aicos-standin-idx-'));
          const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
          const run = (args: string[], input?: string) =>
            execFileSync('git', ['-C', dir, ...args], {
              env,
              encoding: 'utf8',
              ...(input === undefined ? {} : { input }),
            }).trim();
          run(['read-tree', baseSha]);
          for (const c of changes) {
            // ADR-0164: a null content deletes the path; like GitHub, a path the base tree does
            // not hold cannot be deleted.
            if (c.content === null) {
              if (!run(['ls-files', '--', c.path]))
                throw Object.assign(new Error(`cannot delete ${c.path}: not in the base tree`), {
                  status: 422,
                });
              run(['update-index', '--force-remove', '--', c.path]);
              continue;
            }
            const blob = run(['hash-object', '-w', '--stdin'], c.content);
            run(['update-index', '--add', '--cacheinfo', `100644,${blob},${c.path}`]);
          }
          const tree = run(['write-tree']);
          rmSync(tmp, { recursive: true, force: true });
          return tree;
        },
        listBranchPullRequests: async (_o: string, _n: string, branch: string) =>
          s.pulls
            .filter((x) => x.headBranch === branch)
            .reverse()
            .map((x) => ({ ...x })),
        findPullRequest: async (_o: string, _n: string, branch: string) => {
          const p = s.pulls.find((x) => x.headBranch === branch);
          return p ? { ...p } : null;
        },
        openPullRequest: async (
          _o: string,
          _n: string,
          input: { head: string; base: string; title: string; body: string; draft?: boolean },
        ) => {
          const number = s.pulls.length + 1;
          const p: PullRecord = {
            number,
            url: url(number),
            state: 'open',
            headBranch: input.head,
            headSha: git(dir, 'rev-parse', `refs/heads/${input.head}`),
            baseBranch: input.base,
            mergedAt: null,
            mergeCommitSha: null,
            title: input.title,
            body: input.body,
            draft: input.draft === true,
          };
          s.pulls.push(p);
          return { ...p };
        },
        getPullRequest: async (_o: string, _n: string, number: number) => pr(number),
      } as unknown as RepositoryService;
    },
  };
  return s;
}
