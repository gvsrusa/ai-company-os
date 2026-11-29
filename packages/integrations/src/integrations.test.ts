import { describe, expect, it } from 'vitest';
import {
  GitHubRepositoryService,
  ProviderConflict,
  ProviderError,
  redact,
  resolveSecret,
  resolveTenantEnvSecret,
  tenantMayUse,
  tenantSecretPrefix,
  SecretUnavailable,
  signGitHubPayload,
  summarizeCheckRead,
  summarizeChecks,
  verifyGitHubSignature,
} from './index.js';

describe('secret references', () => {
  it('resolves env references only', () => {
    expect(resolveSecret('env:GITHUB_TOKEN', { GITHUB_TOKEN: 'x'.repeat(10) })).toBe(
      'x'.repeat(10),
    );
    expect(() => resolveSecret('env:MISSING_ONE', {})).toThrow(SecretUnavailable);
    for (const bad of ['GITHUB_TOKEN', 'file:/etc/passwd', 'env:lower', 'env:A', 'vault:x'])
      expect(() => resolveSecret(bad, {})).toThrow(SecretUnavailable);
  });
  it('lets a tenant use only its own namespace or operator-shared references', () => {
    const t = '0b5e8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    const other = '9f9e8a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
    const own = `env:${tenantSecretPrefix(t)}GITHUB`;
    const env = {
      [own.slice(4)]: 'tok-own',
      GITHUB_TOKEN: 'tok-platform',
      SHARED_SECRET_REFS: 'env:SHARED_GH',
      SHARED_GH: 'tok-shared',
    };
    expect(resolveTenantEnvSecret(own, t, env)).toBe('tok-own');
    expect(resolveTenantEnvSecret('env:SHARED_GH', t, env)).toBe('tok-shared');
    expect(() => resolveTenantEnvSecret('env:GITHUB_TOKEN', t, env)).toThrow(/not permitted/);
    expect(() => resolveTenantEnvSecret(own, other, env)).toThrow(/not permitted/);
    expect(tenantMayUse('env:SHARED_GH_EXTRA', t, env)).toBe(false);
    // Vault references are company-scoped by construction, but never resolved from the env.
    expect(tenantMayUse('vault:GITHUB_TOKEN', t, env)).toBe(true);
    expect(tenantMayUse('vault:lower', t, env)).toBe(false);
    expect(() => resolveTenantEnvSecret('vault:GITHUB_TOKEN', t, env)).toThrow(SecretUnavailable);
  });
  it('redacts secret values from text', () => {
    expect(redact('token ghp_abcdef123456 leaked', ['ghp_abcdef123456'])).toBe(
      'token [REDACTED] leaked',
    );
  });
});

describe('GitHub webhook signatures', () => {
  const body = new TextEncoder().encode('{"action":"opened"}');
  it('accepts the correct signature only', () => {
    const sig = signGitHubPayload(body, 's3cret-value');
    expect(verifyGitHubSignature(body, sig, 's3cret-value')).toBe(true);
    expect(verifyGitHubSignature(body, sig, 'other-secret')).toBe(false);
    expect(
      verifyGitHubSignature(new TextEncoder().encode('{"action":"closed"}'), sig, 's3cret-value'),
    ).toBe(false);
    expect(verifyGitHubSignature(body, undefined, 's3cret-value')).toBe(false);
    expect(verifyGitHubSignature(body, 'sha1=abc', 's3cret-value')).toBe(false);
  });
});

describe('checks summary', () => {
  const run = (status: string, conclusion: string | null) => ({
    id: null,
    name: 'ci',
    status,
    conclusion,
    url: null,
    app: null,
    startedAt: null,
    completedAt: null,
  });
  it('classifies check runs', () => {
    expect(summarizeChecks([])).toBe('unknown');
    expect(summarizeChecks([run('in_progress', null)])).toBe('pending');
    expect(summarizeChecks([run('completed', 'success')])).toBe('success');
    expect(summarizeChecks([run('completed', 'success'), run('completed', 'failure')])).toBe(
      'failure',
    );
    expect(summarizeChecks([run('completed', 'skipped')])).toBe('neutral');
  });
  it('never summarises a partial read as green (ADR-0071)', () => {
    expect(summarizeCheckRead([run('completed', 'success')], 'truncated')).toBe('incomplete');
    expect(summarizeCheckRead([run('completed', 'skipped')], 'unavailable')).toBe('incomplete');
    expect(summarizeCheckRead([], 'unavailable')).toBe('incomplete');
    expect(summarizeCheckRead([run('completed', 'timed_out')], 'truncated')).toBe('failure');
    expect(summarizeCheckRead([run('completed', 'success')], 'complete')).toBe('success');
  });
});

describe('GitHub check-run reads (ADR-0071)', () => {
  const SHA = 'a'.repeat(40);
  const runs = (from: number, n: number, conclusion = 'success', head = SHA) =>
    Array.from({ length: n }, (_, i) => ({
      id: from + i,
      head_sha: head,
      name: `job-${from + i}`,
      status: 'completed',
      conclusion,
      html_url: null,
    }));
  /** A fake GitHub serving `pages[n-1]` for page n (a number answers that HTTP status). */
  const fake = (
    pages: ({ total_count: number; check_runs: unknown[] } | number)[],
    log: string[] = [],
  ) =>
    (async (url: string | URL) => {
      const u = new URL(String(url));
      log.push(u.search);
      const p = pages[Number(u.searchParams.get('page')) - 1];
      if (p === undefined) return new Response('{"message":"x"}', { status: 404 });
      if (typeof p === 'number') return new Response('{"message":"x"}', { status: p });
      return new Response(JSON.stringify(p), { status: 200 });
    }) as typeof fetch;

  it('pages to the failure on page two and reads it as complete', async () => {
    const log: string[] = [];
    const r = await new GitHubRepositoryService(
      't',
      fake(
        [
          { total_count: 101, check_runs: runs(1, 100) },
          { total_count: 101, check_runs: runs(101, 1, 'failure') },
        ],
        log,
      ),
    ).getChecks('acme', 'orders', SHA);
    expect(r).toMatchObject({ status: 'failure', completeness: 'complete', reportedTotal: 101 });
    expect(r.headSha).toBe(SHA);
    expect(r.runs).toHaveLength(101);
    expect(r.runs[100]).toMatchObject({ id: '101', conclusion: 'failure' });
    expect(log).toEqual(['?per_page=100&page=1', '?per_page=100&page=2']);
  });

  it('keeps the producing app and run times (ADR-0079); malformed values become null', async () => {
    const r = await new GitHubRepositoryService(
      't',
      fake([
        {
          total_count: 2,
          check_runs: [
            {
              id: 1,
              name: 'integration',
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-11-28T10:00:00Z',
              completed_at: '2026-11-28T10:05:00Z',
              app: { id: 15368, slug: 'github-actions' },
            },
            {
              id: 2,
              name: 'integration',
              status: 'completed',
              conclusion: 'success',
              started_at: 'not a time',
              app: { id: '15368', slug: '<b>x</b>' },
            },
          ],
        },
      ]),
    ).getChecks('acme', 'orders', SHA);
    expect(r.runs[0]).toMatchObject({
      app: { id: '15368', slug: 'github-actions' },
      startedAt: '2026-11-28T10:00:00.000Z',
      completedAt: '2026-11-28T10:05:00.000Z',
    });
    expect(r.runs[1]).toMatchObject({ app: null, startedAt: null, completedAt: null });
  });

  it('stops at the page budget: truncated, never green', async () => {
    const r = await new GitHubRepositoryService(
      't',
      fake([
        { total_count: 150, check_runs: runs(1, 100) },
        { total_count: 150, check_runs: runs(101, 50) },
      ]),
    ).getChecks('acme', 'orders', SHA, { maxPages: 1, maxMillis: 10_000 });
    expect(r).toMatchObject({ status: 'incomplete', completeness: 'truncated' });
    expect(r.runs).toHaveLength(100);
  });

  it('a failed later page is unavailable; an observed failure is still reported', async () => {
    const ok = await new GitHubRepositoryService(
      't',
      fake([{ total_count: 120, check_runs: runs(1, 100) }, 502]),
    ).getChecks('acme', 'orders', SHA);
    expect(ok).toMatchObject({ status: 'incomplete', completeness: 'unavailable' });
    const failed = await new GitHubRepositoryService(
      't',
      fake([{ total_count: 120, check_runs: [...runs(1, 99), ...runs(100, 1, 'failure')] }, 503]),
    ).getChecks('acme', 'orders', SHA);
    expect(failed).toMatchObject({ status: 'failure', completeness: 'unavailable' });
  });

  it('a listing short of its total, a total that moves, or a shifted list is truncated', async () => {
    const short = await new GitHubRepositoryService(
      't',
      fake([
        { total_count: 140, check_runs: runs(1, 100) },
        { total_count: 140, check_runs: runs(101, 10) },
      ]),
    ).getChecks('acme', 'orders', SHA);
    expect(short).toMatchObject({ status: 'incomplete', completeness: 'truncated' });
    const moved = await new GitHubRepositoryService(
      't',
      fake([
        { total_count: 101, check_runs: runs(1, 100) },
        { total_count: 102, check_runs: runs(101, 2) },
      ]),
    ).getChecks('acme', 'orders', SHA);
    expect(moved).toMatchObject({ status: 'incomplete', completeness: 'truncated' });
    const shifted = await new GitHubRepositoryService(
      't',
      fake([
        { total_count: 101, check_runs: runs(1, 100) },
        { total_count: 101, check_runs: runs(100, 1) },
      ]),
    ).getChecks('acme', 'orders', SHA);
    expect(shifted).toMatchObject({ status: 'incomplete', completeness: 'truncated' });
    expect(shifted.runs).toHaveLength(100);
  });

  it('drops runs of another commit and keeps bad credentials an error', async () => {
    const r = await new GitHubRepositoryService(
      't',
      fake([
        { total_count: 2, check_runs: [...runs(1, 1), ...runs(2, 1, 'failure', 'b'.repeat(40))] },
      ]),
    ).getChecks('acme', 'orders', SHA);
    expect(r).toMatchObject({ status: 'success', completeness: 'complete' });
    expect(r.runs.map((x) => x.id)).toEqual(['1']);
    await expect(
      new GitHubRepositoryService('t', fake([401])).getChecks('acme', 'orders', SHA),
    ).rejects.toBeInstanceOf(ProviderError);
    const first = await new GitHubRepositoryService('t', fake([500])).getChecks(
      'acme',
      'orders',
      SHA,
    );
    expect(first).toMatchObject({ status: 'incomplete', completeness: 'unavailable', runs: [] });
  });
});

describe('GitHub adapter', () => {
  it('rejects path-traversal and malformed identifiers before any request', async () => {
    let calls = 0;
    const gh = new GitHubRepositoryService('t', async () => {
      calls++;
      return new Response('{}');
    });
    await expect(gh.getRepository('..', 'x')).rejects.toBeInstanceOf(ProviderError);
    await expect(gh.getRepository('acme', '../../etc')).rejects.toBeInstanceOf(ProviderError);
    await expect(gh.downloadTarball('acme', 'shop', 'main; rm -rf /')).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(
      gh.commitToNewBranch('acme', 'shop', 'bad branch name', 'a'.repeat(40), 'm', []),
    ).rejects.toBeInstanceOf(ProviderError);
    expect(calls).toBe(0);
  });
  it('classifies provider failures and never echoes the token', async () => {
    const gh = new GitHubRepositoryService('secret-token-value', async () =>
      Response.json({ message: 'Bad credentials' }, { status: 401 }),
    );
    const err = await gh.getRepository('acme', 'shop').catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 401, transient: false });
    expect(String((err as Error).message)).not.toContain('secret-token-value');
    const down = new GitHubRepositoryService('t', async () => new Response('', { status: 502 }));
    await expect(down.getRepository('acme', 'shop')).rejects.toMatchObject({ transient: true });
  });
  it('maps pull requests including merged state', async () => {
    const gh = new GitHubRepositoryService('t', async () =>
      Response.json({
        number: 7,
        html_url: 'https://github.com/acme/shop/pull/7',
        state: 'closed',
        merged_at: '2026-01-01T00:00:00Z',
        merge_commit_sha: 'd'.repeat(40),
        head: { ref: 'b', sha: 'a'.repeat(40) },
        base: { ref: 'main' },
      }),
    );
    expect(await gh.getPullRequest('acme', 'shop', 7)).toEqual({
      number: 7,
      url: 'https://github.com/acme/shop/pull/7',
      state: 'merged',
      headBranch: 'b',
      headSha: 'a'.repeat(40),
      baseBranch: 'main',
      mergedAt: '2026-01-01T00:00:00Z',
      mergeCommitSha: 'd'.repeat(40),
    });
    // An open PR's merge_commit_sha is GitHub's test merge, not a merge.
    const open = new GitHubRepositoryService('t', async () =>
      Response.json({
        number: 8,
        html_url: 'https://github.com/acme/shop/pull/8',
        state: 'open',
        merged_at: null,
        merge_commit_sha: 'e'.repeat(40),
        head: { ref: 'c', sha: 'b'.repeat(40) },
        base: { ref: 'main' },
      }),
    );
    expect((await open.getPullRequest('acme', 'shop', 8)).mergeCommitSha).toBeNull();
  });
  it('reports who merged a pull request only when GitHub says so, as a plain login (ADR-0082)', async () => {
    const pr = (merged_by: unknown, merged_at: string | null = '2026-01-01T00:00:00Z') =>
      new GitHubRepositoryService('t', async () =>
        Response.json({
          number: 9,
          html_url: 'https://github.com/acme/shop/pull/9',
          state: 'closed',
          merged_at,
          merged_by,
          head: { ref: 'c', sha: 'b'.repeat(40) },
          base: { ref: 'main' },
        }),
      ).getPullRequest('acme', 'shop', 9);
    expect((await pr({ login: 'octo-dev' })).mergedBy).toBe('octo-dev');
    expect((await pr({ login: 'release-bot[bot]' })).mergedBy).toBe('release-bot[bot]');
    expect(await pr({ login: '<script>' })).not.toHaveProperty('mergedBy');
    expect(await pr({ login: 7 })).not.toHaveProperty('mergedBy');
    expect(await pr(null)).not.toHaveProperty('mergedBy');
    expect(await pr({ login: 'octo-dev' }, null)).not.toHaveProperty('mergedBy');
  });
  it('merges with the expected head SHA and maps 405/409 to a conflict', async () => {
    const sent: { method: string; url: string; body: unknown }[] = [];
    let status = 200;
    const gh = new GitHubRepositoryService('t', async (url, init) => {
      sent.push({
        method: String(init?.method),
        url: String(url),
        body: JSON.parse(String(init?.body)),
      });
      if (status !== 200) return Response.json({ message: 'Head branch was modified' }, { status });
      return Response.json({
        sha: 'c'.repeat(40),
        merged: true,
        message: 'Pull Request successfully merged',
      });
    });
    expect(await gh.mergePullRequest('acme', 'shop', 7, 'a'.repeat(40), 'Merge #7')).toEqual({
      merged: true,
      mergeCommitSha: 'c'.repeat(40),
    });
    expect(sent[0]).toEqual({
      method: 'PUT',
      url: 'https://api.github.com/repos/acme/shop/pulls/7/merge',
      body: { sha: 'a'.repeat(40), merge_method: 'merge', commit_title: 'Merge #7' },
    });
    for (status of [405, 409]) {
      const e = await gh
        .mergePullRequest('acme', 'shop', 7, 'a'.repeat(40))
        .catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ProviderConflict);
      expect(e).toMatchObject({ status, transient: false });
    }
    status = 502;
    await expect(gh.mergePullRequest('acme', 'shop', 7, 'a'.repeat(40))).rejects.toMatchObject({
      transient: true,
    });
    await expect(gh.mergePullRequest('acme', 'shop', 7, 'main')).rejects.toBeInstanceOf(
      ProviderError,
    );
    expect(sent).toHaveLength(4);
  });
  it('lists workflow runs for one commit, keeping the provider conclusion', async () => {
    const urls: string[] = [];
    let runs: unknown[] = [];
    const gh = new GitHubRepositoryService('t', async (url) => {
      urls.push(String(url));
      return Response.json({ total_count: runs.length, workflow_runs: runs });
    });
    expect(await gh.listWorkflowRuns('acme', 'shop', 'a'.repeat(40))).toEqual({
      runs: [],
      pages: 1,
      complete: true,
      incomplete: null,
    });
    expect(urls[0]).toBe(
      `https://api.github.com/repos/acme/shop/actions/runs?head_sha=${'a'.repeat(40)}&per_page=100&page=1`,
    );
    runs = [
      {
        id: 11,
        run_attempt: 2,
        name: 'ci',
        head_sha: 'a'.repeat(40),
        status: 'completed',
        conclusion: 'startup_failure',
        html_url: 'https://github.com/acme/shop/actions/runs/11',
        run_started_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:01:00Z',
      },
      { id: 12, run_attempt: 1, head_sha: 'b'.repeat(40), status: 'queued', conclusion: null },
    ];
    expect((await gh.listWorkflowRuns('acme', 'shop', 'a'.repeat(40))).runs).toEqual([
      {
        id: '11',
        attempt: 2,
        name: 'ci',
        headSha: 'a'.repeat(40),
        status: 'completed',
        conclusion: 'startup_failure',
        url: 'https://github.com/acme/shop/actions/runs/11',
        startedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:01:00.000Z',
      },
    ]);
    await expect(gh.listWorkflowRuns('acme', 'shop', 'main')).rejects.toBeInstanceOf(ProviderError);
  });
  it('creates deployments of an exact commit and maps refusals to a conflict', async () => {
    const sent: { method: string; url: string; body: unknown }[] = [];
    let reply: () => Response = () =>
      Response.json(
        {
          id: 42,
          sha: 'a'.repeat(40),
          environment: 'production',
          url: 'https://api.github.com/repos/acme/shop/deployments/42',
          created_at: '2026-01-01T00:00:00Z',
        },
        { status: 201 },
      );
    const gh = new GitHubRepositoryService('t', async (url, init) => {
      sent.push({
        method: String(init?.method),
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      });
      return reply();
    });
    const input = {
      sha: 'a'.repeat(40),
      environment: 'production',
      description: 'Promote',
      payload: { aicosDeploymentId: 'x' },
      productionEnvironment: true,
    };
    expect(await gh.createDeployment('acme', 'shop', input)).toEqual({
      id: '42',
      sha: 'a'.repeat(40),
      environment: 'production',
      url: 'https://api.github.com/repos/acme/shop/deployments/42',
      createdAt: '2026-01-01T00:00:00Z',
    });
    expect(sent[0]).toEqual({
      method: 'POST',
      url: 'https://api.github.com/repos/acme/shop/deployments',
      body: {
        ref: 'a'.repeat(40),
        environment: 'production',
        description: 'Promote',
        payload: { aicosDeploymentId: 'x' },
        auto_merge: false,
        production_environment: true,
        transient_environment: false,
      },
    });
    reply = () =>
      Response.json({ message: 'Conflict: Commit status checks failed' }, { status: 409 });
    await expect(gh.createDeployment('acme', 'shop', input)).rejects.toBeInstanceOf(
      ProviderConflict,
    );
    reply = () => Response.json({ message: 'Auto-merged main into topic' }, { status: 202 });
    await expect(gh.createDeployment('acme', 'shop', input)).rejects.toBeInstanceOf(
      ProviderConflict,
    );
    reply = () => new Response('', { status: 503 });
    await expect(gh.createDeployment('acme', 'shop', input)).rejects.toMatchObject({
      transient: true,
    });
    reply = () =>
      Response.json([
        { id: 1, state: 'in_progress', created_at: '2026-01-01T00:00:00Z' },
        {
          id: 2,
          state: 'success',
          created_at: '2026-01-01T00:05:00Z',
          environment_url: 'https://x',
        },
      ]);
    expect((await gh.listDeploymentStatuses('acme', 'shop', '42')).map((s) => s.state)).toEqual([
      'success',
      'in_progress',
    ]);
    await expect(gh.listDeploymentStatuses('acme', 'shop', '../1')).rejects.toBeInstanceOf(
      ProviderError,
    );
    reply = () =>
      Response.json(
        { id: 3, state: 'success', created_at: '2026-01-01T00:06:00Z' },
        { status: 201 },
      );
    expect(
      await gh.createDeploymentStatus('acme', 'shop', '42', {
        state: 'success',
        environmentUrl: 'https://orders.example',
      }),
    ).toMatchObject({ id: '3', state: 'success' });
    expect(sent.at(-1)).toEqual({
      method: 'POST',
      url: 'https://api.github.com/repos/acme/shop/deployments/42/statuses',
      body: { state: 'success', environment_url: 'https://orders.example', auto_inactive: false },
    });
  });
});

describe('GitHub Link header pagination (Dependabot reads)', () => {
  it('follows rel="next" on the API host only', async () => {
    const { nextLink, FOREIGN_LINK } = await import('./github.js');
    const base = 'https://api.github.com';
    expect(nextLink(null, base)).toBeNull();
    expect(
      nextLink(
        '<https://api.github.com/repositories/1/dependabot/alerts?per_page=100&after=abc>; rel="next", <https://api.github.com/x?before=1>; rel="prev"',
        base,
      ),
    ).toBe('/repositories/1/dependabot/alerts?per_page=100&after=abc');
    expect(nextLink('<https://api.github.com/x?page=1>; rel="prev"', base)).toBeNull();
    expect(nextLink('<https://evil.example/steal>; rel="next"', base)).toBe(FOREIGN_LINK);
    expect(nextLink('<http://127.0.0.1:9/a?b=1>; rel="next"', 'http://127.0.0.1:9')).toBe('/a?b=1');
  });
});

describe('Dependabot reads stop at the page cap as partial', () => {
  it('never reports a capped read as complete', async () => {
    let calls = 0;
    const fake = (async () => {
      calls += 1;
      return new Response(JSON.stringify([{ number: calls, state: 'open' }]), {
        status: 200,
        headers: {
          'content-type': 'application/json',
          link: `<https://api.github.com/repositories/1/dependabot/alerts?after=${calls}>; rel="next"`,
        },
      });
    }) as typeof fetch;
    const r = await new GitHubRepositoryService('t', fake).listDependabotAlerts(
      'acme',
      'orders',
      3,
    );
    expect(r).toMatchObject({ complete: false, pages: 3, incomplete: 'stopped after 3 pages' });
    expect(r.alerts.map((a) => a.number)).toEqual([1, 2, 3]);
  });
});

describe('GitHub deployment lookup for a retried promotion (ADR-0078)', () => {
  const SHA = 'a'.repeat(40);
  const DIGEST = `sha256:${'d'.repeat(64)}`;
  const want = { sha: SHA, environment: 'production', platformId: 'p-1', artifactDigest: DIGEST };
  const rec = (id: number, payload: unknown, extra: Record<string, unknown> = {}) => ({
    id,
    sha: SHA,
    environment: 'production',
    url: `https://api.github.com/repos/acme/shop/deployments/${id}`,
    created_at: '2026-01-01T00:00:00Z',
    payload,
    ...extra,
  });
  const other = (from: number, n: number) =>
    Array.from({ length: n }, (_, i) => rec(from + i, { pipeline: 'other' }));
  /** A GitHub that serves `pages` (index 0 = page 1); a function entry answers that page. */
  const serve = (pages: (unknown[] | (() => Response))[]) => {
    const urls: string[] = [];
    const gh = new GitHubRepositoryService('t', async (url) => {
      urls.push(String(url));
      const page = Number(new URL(String(url)).searchParams.get('page'));
      const p = pages[page - 1] ?? [];
      return typeof p === 'function' ? p() : Response.json(p);
    });
    return { gh, urls };
  };
  const mine = rec(7, { aicosDeploymentId: 'p-1', artifactDigest: DIGEST });

  it('finds the record on a later page, reading the filtered listing page by page', async () => {
    const { gh, urls } = serve([other(100, 100), [mine, ...other(300, 5)]]);
    expect(await gh.findPlatformDeployment('acme', 'shop', want)).toEqual({
      outcome: 'found',
      pages: 2,
      deployment: {
        id: '7',
        sha: SHA,
        environment: 'production',
        url: 'https://api.github.com/repos/acme/shop/deployments/7',
        createdAt: '2026-01-01T00:00:00Z',
      },
    });
    expect(urls).toEqual([
      `https://api.github.com/repos/acme/shop/deployments?sha=${SHA}&environment=production&per_page=100&page=1`,
      `https://api.github.com/repos/acme/shop/deployments?sha=${SHA}&environment=production&per_page=100&page=2`,
    ]);
  });

  it('reports absence only after a complete listing (a short last page)', async () => {
    expect(
      await serve([other(100, 100), []]).gh.findPlatformDeployment('acme', 'shop', want),
    ).toEqual({ outcome: 'absent', pages: 2 });
    expect(await serve([[]]).gh.findPlatformDeployment('acme', 'shop', want)).toEqual({
      outcome: 'absent',
      pages: 1,
    });
  });

  it('is inconclusive when a later page fails, repeats, is malformed or the budget runs out', async () => {
    const fail = () => Response.json({ message: 'boom' }, { status: 500 });
    const cases: [unknown[][] | (unknown[] | (() => Response))[], RegExp][] = [
      [[other(100, 100), fail], /page 2 failed/],
      [[other(100, 100), other(150, 100)], /appeared on two pages/],
      [[other(100, 100), { not: 'a list' } as unknown as unknown[]], /page 2 was not a list/],
      [[other(100, 100), [{ id: 'x' }]], /malformed/],
    ];
    for (const [pages, reason] of cases) {
      const r = await serve(pages).gh.findPlatformDeployment('acme', 'shop', want);
      expect(r.outcome).toBe('inconclusive');
      expect(r.outcome === 'inconclusive' && r.reason).toMatch(reason);
    }
    const { gh, urls } = serve([other(100, 100), other(200, 100), [mine]]);
    const r = await gh.findPlatformDeployment('acme', 'shop', want, {
      maxPages: 2,
      maxMillis: 20_000,
    });
    expect(r).toMatchObject({ outcome: 'inconclusive', pages: 2 });
    expect(urls).toHaveLength(2);
    // A first page that fails is inconclusive too; bad credentials still throw.
    expect((await serve([fail]).gh.findPlatformDeployment('acme', 'shop', want)).outcome).toBe(
      'inconclusive',
    );
    await expect(
      serve([() => Response.json({}, { status: 401 })]).gh.findPlatformDeployment(
        'acme',
        'shop',
        want,
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('reports a match seen before an unread page as a candidate, not a verified match (ADR-0084)', async () => {
    const fail = () => Response.json({ message: 'boom' }, { status: 500 });
    const page1 = [mine, ...other(100, 99)];
    expect(await serve([page1, fail]).gh.findPlatformDeployment('acme', 'shop', want)).toEqual({
      outcome: 'candidate',
      pages: 1,
      reason: expect.stringMatching(/page 2 failed/),
      candidateId: '7',
    });
    // The budget running out with a match read is a candidate too.
    const r = await serve([page1, other(200, 100), []]).gh.findPlatformDeployment(
      'acme',
      'shop',
      want,
      { maxPages: 2, maxMillis: 20_000 },
    );
    expect(r).toMatchObject({ outcome: 'candidate', pages: 2, candidateId: '7' });
    // A conflict already read decides even when a later page fails: those records exist.
    const dup = rec(8, { aicosDeploymentId: 'p-1', artifactDigest: DIGEST });
    const both = await serve([[mine, dup, ...other(100, 98)], fail]).gh.findPlatformDeployment(
      'acme',
      'shop',
      want,
    );
    expect(both).toMatchObject({ outcome: 'conflict', ids: ['7', '8'] });
    // Read completely, the duplicate on page two is a conflict naming both, and a unique match
    // is found.
    expect(
      await serve([page1, [dup]]).gh.findPlatformDeployment('acme', 'shop', want),
    ).toMatchObject({ outcome: 'conflict', ids: ['7', '8'] });
    expect((await serve([page1, []]).gh.findPlatformDeployment('acme', 'shop', want)).outcome).toBe(
      'found',
    );
  });

  it('asks for reconciliation when the matching record differs or more than one matches', async () => {
    const cases: [unknown, RegExp][] = [
      [
        rec(8, { aicosDeploymentId: 'p-1', artifactDigest: `sha256:${'e'.repeat(64)}` }),
        /artifact/,
      ],
      [
        rec(8, { aicosDeploymentId: 'p-1', artifactDigest: DIGEST }, { sha: 'b'.repeat(40) }),
        /revision/,
      ],
      [
        rec(8, JSON.stringify({ aicosDeploymentId: 'p-1', artifactDigest: DIGEST }), {
          repository_url: 'https://api.github.com/repos/acme/fork',
        }),
        /another repository/,
      ],
      [rec(8, { aicosDeploymentId: 'p-1', artifactDigest: DIGEST }), /holds 2 deployments/],
    ];
    for (const [second, reason] of cases) {
      const r = await serve([[mine, second]]).gh.findPlatformDeployment('acme', 'shop', want);
      expect(r.outcome).toBe('conflict');
      expect(r.outcome === 'conflict' && r.reason).toMatch(reason);
    }
  });
});

describe('GitHub Actions run reads within a budget (ADR-0085)', () => {
  const SHA = 'a'.repeat(40);
  const run = (id: number, attempt = 1) => ({
    id,
    run_attempt: attempt,
    head_sha: SHA,
    status: 'completed',
    conclusion: 'success',
  });
  const many = (from: number, n: number) => Array.from({ length: n }, (_, i) => run(from + i));
  /** Serves `pages` (index 0 = page 1); a function entry answers that page itself. */
  const serve = (pages: (unknown | (() => Response))[], total?: number) => {
    const urls: string[] = [];
    const gh = new GitHubRepositoryService('t', async (url) => {
      urls.push(String(url));
      const page = Number(new URL(String(url)).searchParams.get('page'));
      const p = pages[page - 1] ?? [];
      if (typeof p === 'function') return (p as () => Response)();
      return Response.json(
        Array.isArray(p) ? { total_count: total ?? p.length, workflow_runs: p } : p,
      );
    });
    return { gh, urls };
  };

  it('reads a run on page two and stops at the end of the listing', async () => {
    const { gh, urls } = serve([many(1, 100), [run(500, 2)]], 101);
    const r = await gh.listWorkflowRuns('acme', 'shop', SHA);
    expect(r).toMatchObject({ complete: true, pages: 2, incomplete: null });
    expect(r.runs).toHaveLength(101);
    expect(r.runs.at(-1)).toMatchObject({ id: '500', attempt: 2 });
    expect(urls).toHaveLength(2);
  });

  it('a repeated page, a malformed page or entry, or a later failure is partial, never empty', async () => {
    const repeated = await serve([many(1, 100), many(1, 100)], 300).gh.listWorkflowRuns(
      'acme',
      'shop',
      SHA,
    );
    expect(repeated).toMatchObject({ complete: false, pages: 2 });
    expect(repeated.incomplete).toMatch(/appeared on two pages/);
    expect(repeated.runs).toHaveLength(100);

    const missing = await serve([{ total_count: 3 }]).gh.listWorkflowRuns('acme', 'shop', SHA);
    expect(missing).toEqual({
      runs: [],
      pages: 0,
      complete: false,
      incomplete: 'page 1 had no workflow_runs list',
    });
    const noAttempt = await serve([
      [{ id: 9, head_sha: SHA, status: 'queued' }],
    ]).gh.listWorkflowRuns('acme', 'shop', SHA);
    expect(noAttempt).toMatchObject({ complete: false, incomplete: 'page 1 held a malformed run' });

    const forbidden = await serve(
      [many(1, 100), () => Response.json({ message: 'Forbidden' }, { status: 403 })],
      200,
    ).gh.listWorkflowRuns('acme', 'shop', SHA);
    expect(forbidden).toMatchObject({ complete: false, pages: 1 });
    expect(forbidden.incomplete).toMatch(/page 2 could not be read: GitHub returned 403/);
    expect(forbidden.runs).toHaveLength(100);
  });

  it("the first page failing is the caller's to classify; the page cap is partial", async () => {
    await expect(
      serve([() => Response.json({ message: 'Not Found' }, { status: 404 })]).gh.listWorkflowRuns(
        'acme',
        'shop',
        SHA,
      ),
    ).rejects.toMatchObject({ status: 404, transient: false });
    const capped = await serve(
      [many(1, 100), many(101, 100), many(201, 100)],
      1000,
    ).gh.listWorkflowRuns('acme', 'shop', SHA, { maxPages: 2, maxMillis: 60_000 });
    expect(capped).toMatchObject({
      complete: false,
      pages: 2,
      incomplete: 'stopped after 2 pages without reaching the end of the listing',
    });
  });
});
