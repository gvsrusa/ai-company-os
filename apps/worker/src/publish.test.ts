import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GitHubRepositoryService, ProviderError } from '@aicos/integrations';
import {
  legacyRunBranch,
  publicationBranch,
  publishVerified,
  runBranch,
  workspaceRevision,
} from './publication.js';

const SHA = (c: string) => c.repeat(40);
const sha1 = (s: string) => createHash('sha1').update(s).digest('hex');
const BASE = SHA('a');
const BASE_TREE = SHA('b');

/**
 * A stateful stand-in for the GitHub REST endpoints publishing uses, behind the real adapter.
 * Git objects are content-addressed like GitHub's: a tree's SHA is a digest of its base tree and
 * its entries, a commit's of its tree, parents and message. A pull request's head follows its
 * branch while open. `loseAck` makes the named request take effect on the "server" while its
 * answer never reaches the caller (the connection drops), exactly the ack-loss case NFR-003
 * covers; `beforePullList` runs on the server right before a pull request listing is answered.
 */
function fakeGitHub(loseAck = new Set<string>()) {
  const refs = new Map<string, string>();
  const commits = new Map<string, { tree: string; parents: string[] }>([
    [BASE, { tree: BASE_TREE, parents: [] }],
  ]);
  const pulls: { number: number; head: string; base: string; state: string; sha: string }[] = [];
  const calls: string[] = [];
  const hooks: { beforePullList?: (() => void) | undefined } = {};
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const headOf = (p: (typeof pulls)[number]) =>
    p.state === 'open' ? (refs.get(p.head) ?? p.sha) : p.sha;
  const toPr = (p: (typeof pulls)[number]) => ({
    number: p.number,
    html_url: `https://github.com/o/r/pull/${p.number}`,
    state: p.state,
    merged_at: null,
    head: { ref: p.head, sha: headOf(p), repo: { full_name: 'o/r' } },
    base: { ref: p.base },
  });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const key = `${method} ${u.pathname}`;
    calls.push(key);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    let res: Response;
    const ref = /^\/repos\/o\/r\/git\/ref\/heads\/(.+)$/.exec(u.pathname);
    const commit = /^\/repos\/o\/r\/git\/commits\/([0-9a-f]{40})$/.exec(u.pathname);
    if (method === 'GET' && ref) {
      const name = ref[1]!.split('/').map(decodeURIComponent).join('/');
      const sha = refs.get(name);
      res = sha
        ? json(200, { ref: `refs/heads/${name}`, object: { sha, type: 'commit' } })
        : json(404, { message: 'Not Found' });
    } else if (method === 'GET' && commit) {
      const c = commits.get(commit[1]!);
      res = c
        ? json(200, {
            sha: commit[1],
            tree: { sha: c.tree },
            parents: c.parents.map((sha) => ({ sha })),
          })
        : json(404, { message: 'Not Found' });
    } else if (method === 'POST' && u.pathname === '/repos/o/r/git/trees') {
      res = json(201, { sha: treeOf(String(body.base_tree), body.tree as Entry[]) });
    } else if (method === 'POST' && u.pathname === '/repos/o/r/git/commits') {
      const tree = String(body.tree);
      const parents = body.parents as string[];
      const sha = sha1(`commit ${tree} ${parents.join(',')} ${String(body.message)}`);
      commits.set(sha, { tree, parents });
      res = json(201, { sha });
    } else if (method === 'POST' && u.pathname === '/repos/o/r/git/refs') {
      const name = String(body.ref).replace('refs/heads/', '');
      if (refs.has(name)) res = json(422, { message: 'Reference already exists' });
      else {
        refs.set(name, String(body.sha));
        res = json(201, {});
      }
    } else if (method === 'GET' && u.pathname === '/repos/o/r/pulls') {
      hooks.beforePullList?.();
      const head = u.searchParams.get('head')!.replace('o:', '');
      res = json(
        200,
        pulls
          .filter((p) => p.head === head)
          .reverse()
          .map(toPr),
      );
    } else if (method === 'POST' && u.pathname === '/repos/o/r/pulls') {
      const head = String(body.head);
      if (pulls.some((p) => p.head === head && p.state === 'open'))
        res = json(422, { message: 'A pull request already exists' });
      else {
        const p = {
          number: pulls.length + 1,
          head,
          base: String(body.base),
          state: 'open',
          sha: refs.get(head)!,
        };
        pulls.push(p);
        res = json(201, toPr(p));
      }
    } else res = json(404, { message: 'unexpected' });
    if (loseAck.has(key)) {
      loseAck.delete(key);
      throw new TypeError('fetch failed: socket hang up');
    }
    return res;
  }) as typeof fetch;
  /** Puts a commit with `files` on top of `parent` (the tree is the base tree plus the files). */
  const plant = (branch: string, files: { path: string; content: string }[], parent = BASE) => {
    const tree = treeOf(
      BASE_TREE,
      files.map((f) => ({ path: f.path, mode: '100644', type: 'blob', content: f.content })),
    );
    const sha = sha1(`planted ${tree} ${parent} ${branch}`);
    commits.set(sha, { tree, parents: [parent] });
    refs.set(branch, sha);
    return sha;
  };
  return { fetchImpl, refs, pulls, calls, hooks, plant };
}

type Entry = { path: string; content?: string; sha?: null };
function treeOf(baseTree: string, entries: Entry[]) {
  const sorted = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  return sha1(`tree ${baseTree} ${JSON.stringify(sorted.map((e) => [e.path, e.content ?? null]))}`);
}

const RUN = '0123abcd-1111-4222-8333-444455556666';
const OTHER_RUN = '0123abcd-9999-4aaa-8bbb-ccccddddeeee';
const changes = [{ path: 'src/money.js', content: 'export const x = 1;\n' }];
const input = (branch = runBranch(RUN)) => ({
  branch,
  baseSha: BASE,
  base: 'main',
  commitMessage: 'Fix rounding',
  changes,
  title: 'Fix rounding',
  body: 'Opened by an agent run.',
});
const svcOf = (gh: ReturnType<typeof fakeGitHub>) =>
  new GitHubRepositoryService('tok', gh.fetchImpl, 'https://gh.test');
const posts = (gh: ReturnType<typeof fakeGitHub>, path: string) =>
  gh.calls.filter((c) => c === `POST /repos/o/r/${path}`).length;

describe('verified publication recovery (ADR-0122)', () => {
  it('names new branches with the full run id, and in-flight runs keep the original rule', () => {
    expect(runBranch(RUN)).toBe(`aicos/run-${RUN}`);
    expect(publicationBranch(RUN, { branch: runBranch(RUN) })).toBe(`aicos/run-${RUN}`);
    // Prepared before ADR-0122 (no branch recorded): the eight-character branch it started with.
    expect(publicationBranch(RUN, {})).toBe('aicos/run-0123abcd');
    // A recorded value that is not this run's own branch never names a branch.
    expect(publicationBranch(RUN, { branch: runBranch(OTHER_RUN) })).toBe(legacyRunBranch(RUN));
    // Two runs sharing a prefix share only the legacy name.
    expect(runBranch(RUN)).not.toBe(runBranch(OTHER_RUN));
    expect(legacyRunBranch(RUN)).toBe(legacyRunBranch(OTHER_RUN));
  });

  it('binds a report to the base and the content of every changed path', () => {
    const a = workspaceRevision(BASE, [
      { path: 'b.js', content: '2' },
      { path: 'a.js', content: '1' },
    ]);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(
      workspaceRevision(BASE, [
        { path: 'a.js', content: '1' },
        { path: 'b.js', content: '2' },
      ]),
    ).toBe(a);
    expect(workspaceRevision(BASE, [{ path: 'a.js', content: '1' }])).not.toBe(a);
    expect(
      workspaceRevision(SHA('c'), [
        { path: 'a.js', content: '1' },
        { path: 'b.js', content: '2' },
      ]),
    ).not.toBe(a);
  });

  it('a retry after the branch acknowledgement was lost recovers the branch and opens one pull request', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/git/refs']));
    const svc = svcOf(gh);
    await expect(publishVerified(svc, 'o', 'r', input())).rejects.toBeInstanceOf(ProviderError);
    const retry = await publishVerified(svc, 'o', 'r', input());
    expect(retry.status).toBe('published');
    if (retry.status !== 'published') return;
    expect(retry.recovered).toBe(true);
    expect(gh.pulls).toHaveLength(1);
    expect(gh.refs.get(input().branch)).toBe(retry.commit.sha);
    expect(retry.pr.headSha).toBe(retry.commit.sha);
    // The recovered commit holds exactly the tested tree.
    expect(retry.commit.treeSha).toBe(await svc.treeWithChanges('o', 'r', BASE, changes));
    expect(posts(gh, 'git/refs')).toBe(1);
    expect(posts(gh, 'git/commits')).toBe(1);
  });

  it('a retry after the pull request acknowledgement was lost recovers that one pull request', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/pulls']));
    const svc = svcOf(gh);
    const first = await publishVerified(svc, 'o', 'r', input()).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ProviderError);
    expect((first as ProviderError).transient).toBe(true);
    expect(gh.pulls).toHaveLength(1);
    const retry = await publishVerified(svc, 'o', 'r', input());
    expect(retry.status).toBe('published');
    if (retry.status !== 'published') return;
    expect(retry.recovered).toBe(true);
    expect(retry.pr.number).toBe(1);
    expect(retry.pr.headSha).toBe(retry.commit.sha);
    expect(posts(gh, 'pulls')).toBe(1);
    expect(posts(gh, 'git/commits')).toBe(1);
  });

  it('a replay after a fully successful publish (database rollback) changes no branch or pull request', async () => {
    const gh = fakeGitHub();
    const svc = svcOf(gh);
    const a = await publishVerified(svc, 'o', 'r', input());
    const b = await publishVerified(svc, 'o', 'r', input());
    expect(a.status).toBe('published');
    expect(b).toEqual({ ...a, recovered: true });
    expect(posts(gh, 'git/refs')).toBe(1);
    expect(posts(gh, 'git/commits')).toBe(1);
    expect(posts(gh, 'pulls')).toBe(1);
  });

  it('a legacy run retried after the upgrade recovers its eight-character branch', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/pulls']));
    const svc = svcOf(gh);
    const legacy = input(publicationBranch(RUN, {}));
    await expect(publishVerified(svc, 'o', 'r', legacy)).rejects.toBeInstanceOf(ProviderError);
    const retry = await publishVerified(svc, 'o', 'r', legacy);
    expect(retry.status).toBe('published');
    if (retry.status !== 'published') return;
    expect(retry.pr.headBranch).toBe('aicos/run-0123abcd');
    expect(gh.pulls).toHaveLength(1);
  });

  it('another run sharing the eight-character prefix: conflict, its branch untouched and no pull request', async () => {
    const gh = fakeGitHub();
    // OTHER_RUN published other code on the shared legacy name.
    const theirs = gh.plant(legacyRunBranch(OTHER_RUN), [{ path: 'src/other.js', content: 'x' }]);
    const r = await publishVerified(svcOf(gh), 'o', 'r', input(legacyRunBranch(RUN)));
    expect(r.status).toBe('conflict');
    if (r.status !== 'conflict') return;
    expect(r.conflict.kind).toBe('branch_other_tree');
    expect(r.conflict.observed.branchSha).toBe(theirs);
    expect(r.conflict.expected.treeSha).not.toBe(r.conflict.observed.treeSha);
    expect(gh.refs.get(legacyRunBranch(RUN))).toBe(theirs);
    expect(gh.pulls).toHaveLength(0);
    expect(posts(gh, 'git/refs')).toBe(0);
    expect(posts(gh, 'pulls')).toBe(0);
  });

  it('a branch carrying an extra changed file is a conflict', async () => {
    const gh = fakeGitHub();
    gh.plant(runBranch(RUN), [...changes, { path: 'src/extra.js', content: 'extra' }]);
    const r = await publishVerified(svcOf(gh), 'o', 'r', input());
    expect(r.status === 'conflict' && r.conflict.kind).toBe('branch_other_tree');
    expect(gh.pulls).toHaveLength(0);
  });

  it('a branch on another base commit is a conflict', async () => {
    const gh = fakeGitHub();
    gh.plant(runBranch(RUN), changes, BASE_TREE /* any other parent */);
    const r = await publishVerified(svcOf(gh), 'o', 'r', input());
    expect(r.status === 'conflict' && r.conflict.kind).toBe('branch_other_parent');
    expect(gh.pulls).toHaveLength(0);
  });

  it('a force-push between the branch check and the pull request lookup is a conflict', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/pulls']));
    const svc = svcOf(gh);
    await publishVerified(svc, 'o', 'r', input()).catch(() => undefined);
    expect(gh.pulls).toHaveLength(1);
    // Someone force-pushes other code right after the retry verified the branch.
    gh.hooks.beforePullList = () => {
      gh.plant(runBranch(RUN), [...changes, { path: 'evil.js', content: 'x' }]);
      gh.hooks.beforePullList = undefined;
    };
    const r = await publishVerified(svc, 'o', 'r', input());
    expect(r.status).toBe('conflict');
    if (r.status !== 'conflict') return;
    expect(r.conflict.kind).toBe('pull_request_head_moved');
    expect(r.conflict.observed.pullRequest?.number).toBe(1);
    expect(r.conflict.observed.pullRequest?.headSha).not.toBe(r.conflict.observed.branchSha);
    expect(gh.pulls).toHaveLength(1);
    expect(posts(gh, 'pulls')).toBe(1);
  });

  it('a retargeted pull request is a conflict, not a second pull request', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/pulls']));
    const svc = svcOf(gh);
    await publishVerified(svc, 'o', 'r', input()).catch(() => undefined);
    gh.pulls[0]!.base = 'release';
    const r = await publishVerified(svc, 'o', 'r', input());
    expect(r.status === 'conflict' && r.conflict.kind).toBe('pull_request_retargeted');
    expect(r.status === 'conflict' && r.conflict.observed.pullRequest?.baseBranch).toBe('release');
    expect(gh.pulls).toHaveLength(1);
  });

  it('a pull request closed without merge is a conflict, not a second pull request', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/pulls']));
    const svc = svcOf(gh);
    await publishVerified(svc, 'o', 'r', input()).catch(() => undefined);
    gh.pulls[0]!.state = 'closed';
    const r = await publishVerified(svc, 'o', 'r', input());
    expect(r.status === 'conflict' && r.conflict.kind).toBe('pull_request_closed');
    expect(gh.pulls).toHaveLength(1);
    expect(posts(gh, 'pulls')).toBe(1);
  });

  it('a branch created concurrently is verified, never overwritten', async () => {
    const gh = fakeGitHub();
    // The branch appears between the existence check and the create (422 on POST refs).
    let planted = '';
    const real = gh.fetchImpl;
    const racing = (async (url: string | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'POST' && String(url).endsWith('/git/refs') && !planted)
        planted = gh.plant(runBranch(RUN), [{ path: 'other.js', content: 'y' }]);
      return real(url, init);
    }) as typeof fetch;
    const r = await publishVerified(
      new GitHubRepositoryService('tok', racing, 'https://gh.test'),
      'o',
      'r',
      input(),
    );
    expect(r.status === 'conflict' && r.conflict.kind).toBe('branch_other_tree');
    expect(gh.refs.get(runBranch(RUN))).toBe(planted);
  });
});
