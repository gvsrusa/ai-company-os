import { describe, expect, it } from 'vitest';
import { GitHubRepositoryService, ProviderConflict } from '@aicos/integrations';

/**
 * Live GitHub check for workflow-run reads and the Deployments API (LIF-009, OPS-003; ADR-0038).
 * Runs only when GITHUB_TOKEN and AICOS_DEMO_REPO (owner/name) are provided; otherwise skips
 * visibly. It creates GitHub objects (one deployment and its statuses) only when the token's
 * account is the repository owner, so nothing is authored by anyone else.
 */
const token = process.env.GITHUB_TOKEN;
const repo = process.env.AICOS_DEMO_REPO;

describe.skipIf(!token || !repo)('GitHub workflow runs and deployments (live)', () => {
  const gh = new GitHubRepositoryService(token ?? '');
  const [owner, name] = (repo ?? '/').split('/') as [string, string];

  it('reads workflow runs for the default branch head and reports what GitHub has', async () => {
    const r = await gh.getRepository(owner, name);
    const runs = await gh.listWorkflowRuns(owner, name, r.headSha);
    // Billing-blocked or disabled Actions yield no runs; whatever GitHub returns is recorded.
    expect(Array.isArray(runs)).toBe(true);
    for (const run of runs) {
      expect(run.headSha).toBe(r.headSha);
      expect(run.id).toMatch(/^\d+$/);
    }
  });

  it('records a deployment of the exact head commit and its status', async () => {
    const me = await gh.whoAmI();
    expect(me.login.toLowerCase(), 'deployments are created only as the repository owner').toBe(
      owner.toLowerCase(),
    );
    const r = await gh.getRepository(owner, name);
    let created;
    try {
      created = await gh.createDeployment(owner, name, {
        sha: r.headSha,
        environment: 'development',
        description: 'AI Company OS live adapter check',
        payload: { aicosDeploymentId: 'live-adapter-check' },
        productionEnvironment: false,
      });
    } catch (e) {
      // GitHub refuses when the commit's status checks failed (e.g. Actions blocked by billing):
      // an explicit refusal that the platform records as a failed deployment, never a success.
      expect(e).toBeInstanceOf(ProviderConflict);
      expect((e as Error).message).toMatch(/status checks failed/i);
      return;
    }
    expect(created.sha).toBe(r.headSha);
    expect(created.id).toMatch(/^\d+$/);
    const status = await gh.createDeploymentStatus(owner, name, created.id, {
      state: 'success',
      description: 'Live adapter check (no rollout performed)',
    });
    expect(status.state).toBe('success');
    const statuses = await gh.listDeploymentStatuses(owner, name, created.id);
    expect(statuses[0]).toMatchObject({ state: 'success' });
    // Leave nothing looking active: mark the check deployment inactive.
    await gh.createDeploymentStatus(owner, name, created.id, { state: 'inactive' });
  });
});

it.skipIf(Boolean(token && repo))(
  'live GitHub deployment checks need GITHUB_TOKEN and AICOS_DEMO_REPO (skipped)',
  () => {
    expect(token && repo).toBeFalsy();
  },
);
