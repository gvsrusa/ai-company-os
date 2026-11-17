import { describe, expect, it } from 'vitest';
import { GitHubRepositoryService, ProviderError } from '@aicos/integrations';
import { ensurePullRequest } from './coding.js';

const SHA = (c: string) => c.repeat(40);

/**
 * A stateful stand-in for the GitHub REST endpoints publishing uses, behind the real adapter.
 * `loseAck` makes the named request take effect on the "server" while its answer never reaches
 * the caller (the connection drops), exactly the ack-loss case NFR-003 covers.
 */
function fakeGitHub(loseAck: Set<string>) {
  const refs = new Map<string, string>();
  const pulls: { number: number; head: string; base: string; title: string }[] = [];
  const calls: string[] = [];
  let commits = 0;
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? 'GET';
    const key = `${method} ${u.pathname}`;
    calls.push(key);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    let res: Response;
    const ref = /^\/repos\/o\/r\/git\/ref\/heads\/(.+)$/.exec(u.pathname);
    if (method === 'GET' && ref) {
      const sha = refs.get(decodeURIComponent(ref[1]!));
      res = sha ? json(200, { object: { sha } }) : json(404, { message: 'Not Found' });
    } else if (method === 'GET' && u.pathname.startsWith('/repos/o/r/git/commits/')) {
      res = json(200, { tree: { sha: SHA('t') } });
    } else if (method === 'POST' && u.pathname === '/repos/o/r/git/trees') {
      res = json(201, { sha: SHA('e') });
    } else if (method === 'POST' && u.pathname === '/repos/o/r/git/commits') {
      commits += 1;
      res = json(201, { sha: SHA(String(commits)) });
    } else if (method === 'POST' && u.pathname === '/repos/o/r/git/refs') {
      const name = String(body.ref).replace('refs/heads/', '');
      if (refs.has(name)) res = json(422, { message: 'Reference already exists' });
      else {
        refs.set(name, String(body.sha));
        res = json(201, {});
      }
    } else if (method === 'GET' && u.pathname === '/repos/o/r/pulls') {
      const head = u.searchParams.get('head')!.replace('o:', '');
      res = json(
        200,
        pulls.filter((p) => p.head === head).map((p) => pr(p, refs.get(p.head)!)),
      );
    } else if (method === 'POST' && u.pathname === '/repos/o/r/pulls') {
      const p = {
        number: pulls.length + 1,
        head: String(body.head),
        base: String(body.base),
        title: String(body.title),
      };
      pulls.push(p);
      res = json(201, pr(p, refs.get(p.head)!));
    } else res = json(404, { message: 'unexpected' });
    if (loseAck.has(key)) {
      loseAck.delete(key);
      throw new TypeError('fetch failed: socket hang up');
    }
    return res;
  }) as typeof fetch;
  return { fetchImpl, refs, pulls, calls };
}

function pr(p: { number: number; head: string; base: string }, sha: string) {
  return {
    number: p.number,
    html_url: `https://github.test/o/r/pull/${p.number}`,
    state: 'open',
    merged_at: null,
    head: { ref: p.head, sha },
    base: { ref: p.base },
  };
}

const input = {
  branch: 'aicos/run-0123abcd',
  baseSha: SHA('a'),
  base: 'main',
  commitMessage: 'Fix rounding',
  changes: [{ path: 'src/money.js', content: 'export const x = 1;\n' }],
  title: 'Fix rounding',
  body: 'Opened by an agent run.',
};

describe('publishing is idempotent per run branch (NFR-003)', () => {
  it('a retry after the pull request acknowledgement was lost finds it by branch', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/pulls']));
    const svc = new GitHubRepositoryService('tok', gh.fetchImpl, 'https://gh.test');
    // First attempt: GitHub opens the pull request, but the answer never arrives.
    const first = await ensurePullRequest(svc, 'o', 'r', input).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ProviderError);
    expect((first as ProviderError).transient).toBe(true);
    expect(gh.pulls).toHaveLength(1);
    // The activity is retried: the existing branch and pull request are reused.
    const retry = await ensurePullRequest(svc, 'o', 'r', input);
    expect(gh.pulls).toHaveLength(1);
    expect(retry.pr.number).toBe(1);
    expect(retry.pr.headSha).toBe(retry.commit.sha);
    expect(gh.calls.filter((c) => c === 'POST /repos/o/r/pulls')).toHaveLength(1);
    expect(gh.calls.filter((c) => c === 'POST /repos/o/r/git/commits')).toHaveLength(1);
  });

  it('a retry after the branch acknowledgement was lost reuses the branch and opens one pull request', async () => {
    const gh = fakeGitHub(new Set(['POST /repos/o/r/git/refs']));
    const svc = new GitHubRepositoryService('tok', gh.fetchImpl, 'https://gh.test');
    await expect(ensurePullRequest(svc, 'o', 'r', input)).rejects.toBeInstanceOf(ProviderError);
    const retry = await ensurePullRequest(svc, 'o', 'r', input);
    expect(gh.pulls).toHaveLength(1);
    expect(gh.refs.get(input.branch)).toBe(retry.commit.sha);
    expect(gh.calls.filter((c) => c === 'POST /repos/o/r/git/refs')).toHaveLength(1);
  });

  it('a replay after a fully successful publish (database rollback) changes nothing on GitHub', async () => {
    const gh = fakeGitHub(new Set());
    const svc = new GitHubRepositoryService('tok', gh.fetchImpl, 'https://gh.test');
    const a = await ensurePullRequest(svc, 'o', 'r', input);
    const before = gh.calls.filter((c) => c.startsWith('POST')).length;
    const b = await ensurePullRequest(svc, 'o', 'r', input);
    expect(b).toEqual(a);
    expect(gh.calls.filter((c) => c.startsWith('POST')).length).toBe(before);
  });
});
