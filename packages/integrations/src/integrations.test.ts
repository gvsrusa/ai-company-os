import { describe, expect, it } from 'vitest';
import {
  GitHubRepositoryService,
  ProviderConflict,
  ProviderError,
  redact,
  resolveSecret,
  resolveTenantSecret,
  tenantMayUse,
  tenantSecretPrefix,
  SecretUnavailable,
  signGitHubPayload,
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
    expect(resolveTenantSecret(own, t, env)).toBe('tok-own');
    expect(resolveTenantSecret('env:SHARED_GH', t, env)).toBe('tok-shared');
    expect(() => resolveTenantSecret('env:GITHUB_TOKEN', t, env)).toThrow(/not permitted/);
    expect(() => resolveTenantSecret(own, other, env)).toThrow(/not permitted/);
    expect(tenantMayUse('env:SHARED_GH_EXTRA', t, env)).toBe(false);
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
    name: 'ci',
    status,
    conclusion,
    url: null,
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
    });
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
});
