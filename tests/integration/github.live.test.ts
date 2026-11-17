import { describe, expect, it } from 'vitest';
import { GitHubRepositoryService } from '@aicos/integrations';

/**
 * Live GitHub contract check for the RepositoryService adapter (INT-002/003). Runs only when
 * GITHUB_TOKEN and AICOS_DEMO_REPO (owner/name) are provided; otherwise skips visibly.
 */
const token = process.env.GITHUB_TOKEN;
const repo = process.env.AICOS_DEMO_REPO;

describe.skipIf(!token || !repo)('GitHub adapter against a real repository', () => {
  const gh = new GitHubRepositoryService(token ?? '');
  const [owner, name] = (repo ?? '/').split('/') as [string, string];

  it('identifies the account and reads repository metadata', async () => {
    const me = await gh.whoAmI();
    expect(me.login.length).toBeGreaterThan(0);
    const r = await gh.getRepository(owner, name);
    expect(r).toMatchObject({ owner, name, defaultBranch: 'main', visibility: 'private' });
    expect(r.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(r.providerRepoId).toMatch(/^\d+$/);
  });

  it('downloads the tree tarball at an exact commit', async () => {
    const r = await gh.getRepository(owner, name);
    const tar = await gh.downloadTarball(owner, name, r.headSha);
    expect(tar.byteLength).toBeGreaterThan(100);
    expect([tar[0], tar[1]]).toEqual([0x1f, 0x8b]); // gzip magic
  });

  it('reads check runs for the default branch head', async () => {
    const r = await gh.getRepository(owner, name);
    const checks = await gh.getChecks(owner, name, r.headSha);
    expect(['unknown', 'pending', 'success', 'failure', 'neutral']).toContain(checks.status);
  });

  it('reads Dependabot alerts, or answers 403/404 when they are not enabled (OPS-004)', async () => {
    try {
      const alerts = await gh.listDependabotAlerts(owner, name);
      for (const a of alerts) expect(a.number).toBeGreaterThan(0);
    } catch (e) {
      // Recorded as "not enabled" by the API, never as zero vulnerabilities.
      expect(e).toMatchObject({ transient: false });
      expect([403, 404]).toContain((e as { status: number }).status);
    }
  });

  it('reports a missing repository as a non-transient 404', async () => {
    await expect(gh.getRepository(owner, 'definitely-not-a-repo-aicos')).rejects.toMatchObject({
      status: 404,
      transient: false,
    });
  });
});

it.skipIf(Boolean(token && repo))(
  'live GitHub checks need GITHUB_TOKEN and AICOS_DEMO_REPO (skipped)',
  () => {
    expect(token && repo).toBeFalsy();
  },
);
