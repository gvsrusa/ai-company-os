import { githubRepositoryTransport } from '../support/github-transport.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CodingSetup,
  ExecutionPolicy,
  InvitationCreated,
  Repository,
  RunPreview,
  RunnableWork,
  Task,
} from '@aicos/contracts';
import {
  ProviderError,
  tenantSecretPrefix,
  type GitHubRepositoryService,
} from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { gitRoot, type GitRoot } from '../support/git.js';
import { actionHref, setupLink } from '../../apps/web/src/components/setup-actions.js';
import { repositoryFix } from '../../apps/web/src/components/repository-blocker.js';

/**
 * ADR-0165: coding readiness. Catalog verification answers "can we inspect this repository?";
 * a run whose tools need a working copy also needs one the worker can prepare: a GitHub
 * repository, verified, read through an active GitHub connection with a credential. The
 * first-deliverable checklist (Home), the runnable-work finder and the run preview give the same
 * result, the shared start path rechecks it under the task lock before any run or dispatch, and
 * a run without workspace tools is unaffected. Reading Home or previewing calls no provider.
 * Real PostgreSQL with RLS, Keycloak tokens and a real git repository on disk; GitHub is a
 * scripted stand-in for its repository read.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let repos: GitRoot;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const onGitHub = new Set<string>();
let githubReads = 0;
const github = (() =>
  ({
    provider: 'github',
    getRepository: async (owner: string, name: string) => {
      githubReads += 1;
      if (!onGitHub.has(`${owner}/${name}`)) throw new ProviderError('Not Found', 404, false);
      return {
        providerRepoId: '4242',
        owner,
        name,
        defaultBranch: 'main',
        visibility: 'private' as const,
        headSha: 'a'.repeat(40),
      };
    },
  }) as unknown as GitHubRepositoryService) satisfies (token: string) => GitHubRepositoryService;

type Setup = ReturnType<typeof CodingSetup.parse>;
const stepOf = (s: Setup, key: string) => {
  const x = s.steps.find((y) => y.key === key);
  if (!x) throw new Error(`no step ${key}`);
  return x;
};
const setup = async (project: string, task?: string) =>
  CodingSetup.parse(
    (
      await alice
        .at(native.publicUrl)
        .get(`/v1/projects/${project}/coding-setup`, h)
        .query(task ? { task } : {})
        .expect(200)
    ).body,
  );
const preview = async (task: string, agent: string, who = alice) =>
  RunPreview.parse(
    await compareApiRead(
      client(native.publicUrl, who === alice ? 'alice@alpha.test' : 'carol@alpha.test'),
      who,
      `/v1/tasks/${task}/run-preview?agentId=${agent}`,
      h,
    ),
  );
const counts = async () =>
  (
    await db.su.query<{ runs: number; dispatches: number; intents: number }>(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT count(*)::int FROM run_dispatches WHERE tenant_id = $1) AS dispatches,
              (SELECT count(*)::int FROM task_run_intents WHERE tenant_id = $1) AS intents`,
      [tenant],
    )
  ).rows[0];

async function project(company: string, slug: string) {
  const id = (
    await alice.post(`/v1/companies/${company}/projects`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const product = (
    await alice.post(`/v1/companies/${company}/products`, { slug, name: slug }, h).expect(201)
  ).body.id as string;
  const app = (
    await alice
      .post(
        `/v1/companies/${company}/applications`,
        { slug, name: `${slug} web`, productId: product, owningProjectId: id },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { id, app };
}
const register = async (app: string, url: string) =>
  Repository.parse(
    (await alice.post(`/v1/applications/${app}/repositories`, { url }, h).expect(201)).body,
  );
async function task(projectId: string, title: string, repositoryId: string) {
  const id = Task.parse(
    (await alice.post(`/v1/projects/${projectId}/tasks`, { title, repositoryId }, h).expect(201))
      .body,
  ).id;
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}
const versionOf = async (id: string) =>
  (await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [id])).rows[0]!
    .version;
const start = (taskId: string, agentId: string, who = alice) =>
  who.post(`/v1/tasks/${taskId}/runs`, { agentId }, h);

let transport: Awaited<ReturnType<typeof githubRepositoryTransport>> | undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  repos = gitRoot();
  repos.create('acme', 'shop', { 'README.md': '# shop\n' });
  native = await startNative(db.runtimeUrl, {
    TEMPORAL_TASK_QUEUE: 'agent-runs-unused-in-test',
    WORKER_POOLS_ENABLED: 'true',
  });
  transport = await githubRepositoryTransport(github);
  api = await startRustApi(db, { env: { ...transport.env, LOCAL_GIT_ROOT: repos.root } });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'coding-readiness');
  h = { 'X-Tenant-Id': tenant };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.ghVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.ghVar] = 'test-only-token';
  await api.restart();
  ids.company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${ids.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${ids.company}/execution-policy`,
      {
        allowedTools: ['task_details', 'workspace_read', 'workspace_write'],
        allowedModelRoutes: ['ollama:qwen3:4b'],
        maxSteps: 8,
        maxToolCalls: 12,
        maxTotalTokens: 200_000,
        maxDurationSeconds: 900,
        maxCostMicros: Math.max(cur.maxCostMicros, 100_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  const agent = async (slug: string, allowedTools: string[]) =>
    (
      await alice
        .post(
          `/v1/companies/${ids.company}/agents`,
          {
            slug,
            name: slug.charAt(0).toUpperCase() + slug.slice(1),
            roleTitle: 'Engineer',
            instructions: 'Change the code. /no_think',
            allowedTools,
            modelRoutes: ['ollama:qwen3:4b'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  ids.cody = await agent('cody', ['workspace_read', 'workspace_write']);
  ids.nora = await agent('nora', ['task_details']);
}, 120_000);
afterAll(async () => {
  await transport?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  repos?.remove();
  if (ids.ghVar) Reflect.deleteProperty(process.env, ids.ghVar);
});

describe('a verified local git repository', () => {
  it('catalog verification stays successful; coding shows the local-only blocker everywhere', async () => {
    const p = await project(ids.company!, 'local');
    ids.localProject = p.id;
    ids.localApp = p.app;
    const local = await register(p.app, repos.url('acme', 'shop'));
    ids.localRepo = local.id;
    expect(
      Repository.parse(
        (await alice.post(`/v1/repositories/${local.id}/verify`, {}, h).expect(200)).body,
      ),
    ).toMatchObject({ verificationStatus: 'verified', provider: 'local_git' });
    ids.localTask = await task(p.id, 'Change the shop footer', local.id);
    const reads = githubReads;
    const before = await counts();

    // Home and the checklist: verification is done, the run preview names the specific blocker.
    await alice
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/first-deliverable`, h)
      .query({ project: p.id })
      .expect(200);
    const s = await setup(p.id, ids.localTask);
    expect(stepOf(s, 'repository_verified').state).toBe('done');
    expect(stepOf(s, 'github_connection').state).toBe('not_applicable');
    const run = stepOf(s, 'run_preview');
    expect(run.state).toBe('todo');
    expect(run.evidence).toContain('acme/shop is a local git repository');
    expect(run.evidence).toContain('only prepare a working copy from GitHub');
    // No GitHub repository in the project yet: the remedy registers one on its application.
    expect(run.nextAction).toEqual({
      kind: 'register_repository',
      label: 'Register a GitHub repository',
      permitted: true,
      target: { type: 'application', id: p.app },
    });
    expect(s.ready).toBe(false);
    const base = `/t/${tenant}`;
    expect(setupLink(base, ids.company!, p.id, run)).toEqual({
      kind: 'act',
      href: `${base}/a/${p.app}?tab=repositories#repos-h`,
      label: 'Register a GitHub repository',
    });

    // The run preview: blocking, with the repository judged.
    const pv = await preview(ids.localTask, ids.cody!);
    expect(pv.ready).toBe(false);
    const reason = pv.reasons.find((r) => r.code === 'repository_local_only');
    expect(reason).toMatchObject({
      blocking: true,
      repository: {
        id: local.id,
        name: 'acme/shop',
        provider: 'local_git',
        applicationId: p.app,
        projectId: p.id,
      },
    });
    expect(repositoryFix(base, reason!)).toEqual({
      href: `${base}/a/${p.app}?tab=repositories#repos-h`,
      label: 'Open the project’s repositories',
    });
    // An auditor previews the same facts.
    expect((await preview(ids.localTask, ids.cody!, carol)).reasons).toEqual(pv.reasons);

    // The runnable-work finder: the same blocker on its closest pair.
    const work = RunnableWork.parse(
      (await alice.get(`/v1/projects/${p.id}/runnable-work`, h).expect(200)).body,
    );
    expect(work.outcome).toBe('blocked');
    expect(work.best?.blockers.map((b) => b.code)).toEqual(['repository_local_only']);
    expect(work.best?.remedy).toMatchObject({ kind: 'register_repository' });

    // Reading Home, the checklist, the finder or the preview called no provider and wrote nothing.
    expect(githubReads).toBe(reads);
    expect(await counts()).toEqual(before);

    // The start refuses it with a stable code; no run, dispatch or task change.
    const v = await versionOf(ids.localTask);
    const r = await start(ids.localTask, ids.cody!).expect(409);
    expect(r.body).toMatchObject({
      code: 'repository_not_codable',
      detail: reason?.message,
    });
    expect(await counts()).toEqual(before);
    expect(await versionOf(ids.localTask)).toBe(v);
  });

  it('with a GitHub repository in the project, the remedy chooses it on the task, keeping the employee', async () => {
    const gh = await register(ids.localApp!, 'https://github.com/acme/shop-gh');
    ids.ghUnverified = gh.id;
    const s = await setup(ids.localProject!, ids.localTask);
    const run = stepOf(s, 'run_preview');
    expect(run.nextAction).toEqual({
      kind: 'prepare_task',
      label: 'Choose a GitHub repository for the task',
      permitted: true,
      target: { type: 'task', id: ids.localTask, agentId: ids.cody },
    });
    const base = `/t/${tenant}`;
    expect(actionHref(base, ids.company!, run.nextAction!)).toBe(
      `${base}/task/${ids.localTask}?agent=${ids.cody}`,
    );
  });

  it('a run whose tools need no working copy still starts on the local repository', async () => {
    const pv = await preview(ids.localTask!, ids.nora!);
    expect(pv.reasons.map((r) => r.code)).not.toContain('repository_local_only');
    expect(pv.ready).toBe(true);
    const before = await counts();
    await start(ids.localTask!, ids.nora!).expect(202);
    const after = await counts();
    expect(after.runs).toBe(before.runs + 1);
    expect(after.dispatches).toBe(before.dispatches + 1);
  });
});

describe('a GitHub repository', () => {
  it('unverified: the preview and start name it; verified through an active connection: it passes', async () => {
    const p = await project(ids.company!, 'hub');
    ids.hubProject = p.id;
    const repo = await register(p.app, 'https://github.com/acme/hub');
    onGitHub.add('acme/hub');
    ids.hubTask = await task(p.id, 'Change the hub header', repo.id);
    const pv = await preview(ids.hubTask, ids.cody!);
    const reason = pv.reasons.find((r) => r.code === 'repository_unverified');
    expect(reason).toMatchObject({ blocking: true, repository: { id: repo.id } });
    expect(reason?.message).toBe(
      'acme/hub has never been verified; a coding run needs it verified through an active GitHub connection.',
    );
    const s = await setup(p.id, ids.hubTask);
    expect(stepOf(s, 'run_preview').nextAction).toMatchObject({
      kind: 'verify_repository',
      target: { type: 'repository', id: repo.id, applicationId: p.app },
    });
    const before = await counts();
    expect((await start(ids.hubTask, ids.cody!).expect(409)).body).toMatchObject({
      code: 'repository_not_codable',
      detail: reason?.message,
    });
    expect(await counts()).toEqual(before);

    // Verified with GitHub through an active GitHub connection of the company.
    ids.conn = (
      await db.su.query<{ id: string }>(
        `INSERT INTO connections (tenant_id, company_id, provider, display_name, credential_ref, status, created_by, account_login, last_verified_at)
         VALUES ($1,$2,'github','Acme GitHub',$3,'active',$4,'acme-bot',now()) RETURNING id`,
        [tenant, ids.company, `env:${ids.ghVar}`, ids.alice],
      )
    ).rows[0]!.id;
    expect(
      Repository.parse(
        (
          await alice
            .post(`/v1/repositories/${repo.id}/verify`, { connectionId: ids.conn }, h)
            .expect(200)
        ).body,
      ),
    ).toMatchObject({ verificationStatus: 'verified' });
    const reads = githubReads;
    const ok = await preview(ids.hubTask, ids.cody!);
    expect(ok.ready).toBe(true);
    expect(ok.effectiveTools).toContain('workspace_write');
    expect(ok.reasons.filter((r) => r.code.startsWith('repository_'))).toEqual([]);
    const done = await setup(p.id, ids.hubTask);
    expect(stepOf(done, 'run_preview')).toMatchObject({
      state: 'done',
      nextAction: { kind: 'start_run' },
    });
    expect(githubReads).toBe(reads);
  });

  it('the connection revoked between preview and start: refused, zero new runs or dispatches', async () => {
    expect((await preview(ids.hubTask!, ids.cody!)).ready).toBe(true);
    const cv = (
      await db.su.query<{ version: number }>(`SELECT version FROM connections WHERE id = $1`, [
        ids.conn,
      ])
    ).rows[0]!.version;
    await alice
      .post(`/v1/connections/${ids.conn}/revoke`, {}, { ...h, 'If-Match': `"${cv}"` })
      .expect(200);
    const before = await counts();
    const v = await versionOf(ids.hubTask!);
    const r = await start(ids.hubTask!, ids.cody!).expect(409);
    expect(r.body).toMatchObject({
      code: 'repository_not_codable',
    });
    expect(r.body.detail).toContain('which is revoked');
    expect(await counts()).toEqual(before);
    expect(await versionOf(ids.hubTask!)).toBe(v);
    // An authorization in advance is refused for the same reason (its start would be).
    const gate = Task.parse(
      (
        await alice
          .post(`/v1/projects/${ids.hubProject}/tasks`, { title: 'Agree it' }, h)
          .expect(201)
      ).body,
    ).id;
    await db.su.query(
      `INSERT INTO task_dependencies (tenant_id, company_id, task_id, depends_on_task_id, reason)
       SELECT tenant_id, company_id, $1, $2, 'needs agreement' FROM tasks WHERE id = $1`,
      [ids.hubTask, gate],
    );
    const authorize = await alice
      .put(
        `/v1/tasks/${ids.hubTask}/run-intent`,
        { agentId: ids.cody, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
        { ...h, 'If-Match': `"${await versionOf(ids.hubTask!)}"` },
      )
      .expect(409);
    expect(authorize.body.detail).toContain('which is revoked');
    expect(await counts()).toEqual(before);
    await db.su.query(`DELETE FROM task_dependencies WHERE task_id = $1`, [ids.hubTask]);
    const pv = await preview(ids.hubTask!, ids.cody!);
    expect(pv.reasons.find((x) => x.code === 'repository_connection_inactive')).toMatchObject({
      blocking: true,
    });
    const s = await setup(ids.hubProject!, ids.hubTask);
    expect(stepOf(s, 'run_preview').nextAction).toMatchObject({
      kind: 'verify_repository',
      label: 'Verify through an active GitHub connection',
    });
  });

  it('negative: the auditor cannot start, another tenant cannot preview', async () => {
    await start(ids.hubTask!, ids.cody!, carol).expect(403);
    const other = await createTenant(bob, 'coding-readiness-other');
    await bob
      .get(`/v1/tasks/${ids.hubTask}/run-preview`, { 'X-Tenant-Id': other })
      .query({ agentId: ids.cody })
      .expect(404);
    await bob
      .post(`/v1/tasks/${ids.hubTask}/runs`, { agentId: ids.cody }, { 'X-Tenant-Id': other })
      .expect(404);
  });
});
