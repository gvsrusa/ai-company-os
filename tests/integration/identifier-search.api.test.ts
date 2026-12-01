import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ApprovalRequest, Build, Deployment, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0095: the tenant search resolves the identifiers founders copy — a run id, a build id, a
 * full commit SHA, an artifact digest — to the exact run, build or deployment, lists every build
 * of a shared SHA or digest with its repository, and matches approval titles of every request
 * (not only the newest 200), with the approval center's fallback for legacy targets. Real
 * Keycloak users, real PostgreSQL with RLS.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const builds: Record<string, Build> = {};

const R = 'ab12'.repeat(10); // the shared revision, rebuilt
const R2 = 'cd34'.repeat(10);
const D1 = `sha256:${'e1'.repeat(32)}`; // reproducible: two builds share it
const D2 = `sha256:${'f2'.repeat(32)}`;
const UNKNOWN = `sha256:${'09'.repeat(32)}`;

const ok = async (c: ApiClient, q: string, t = tenant, extra = '') =>
  SearchPage.parse(
    (
      await c
        .at(native.publicUrl)
        .get(
          `/v1/tenants/${t}/search?q=${encodeURIComponent(q)}${extra.includes('limit=') ? '' : '&limit=25'}${extra}`,
        )
        .expect(200)
    ).body,
  );

async function repo(t: string, company: string, app: string, name: string, by: string) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme',$4,'local_git',$5,$6) RETURNING id`,
      [t, company, app, name, `file:///srv/git/acme/${name}`, by],
    )
  ).rows[0]!.id;
}

async function build(
  c: ApiClient,
  headers: Record<string, string>,
  app: string,
  repositoryId: string,
  revision: string,
  digest: string,
  name: string,
) {
  return Build.parse(
    (
      await c
        .post(
          `/v1/applications/${app}/builds`,
          {
            repositoryId,
            revision,
            source: 'api',
            externalId: `pipeline-${randomUUID()}`,
            name,
            status: 'succeeded',
            startedAt: new Date(Date.now() - 600_000).toISOString(),
            finishedAt: new Date().toISOString(),
            artifacts: [{ name: 'orders', digest, kind: 'container' }],
          },
          headers,
        )
        .expect(201)
    ).body,
  );
}

async function approval(
  company: string,
  action: string,
  target: object,
  at: string,
  digest = `sha256:${randomUUID().replace(/-/g, '').padEnd(64, '0')}`,
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id, created_at)
       VALUES ($1,$2,$3,$4,$5,'human',$6,'r',0,1,'admin',now() + interval '1 day',gen_random_uuid(),$7)
       RETURNING id`,
      [tenant, company, action, JSON.stringify(target), digest, ids.alice, at],
    )
  ).rows[0]!.id;
}

const merge = (repo: string, number: number) => ({
  pullRequestId: randomUUID(),
  repositoryId: randomUUID(),
  owner: 'acme',
  repo,
  number,
  headSha: 'c'.repeat(40),
  baseBranch: 'main',
});

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'ident-search');
  bobTenant = await createTenant(bob, 'ident-search-other');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': bobTenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.bob = (await bob.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');

  ids.repo = await repo(tenant, p.company, p.commerceApp, 'orders', ids.alice);
  ids.mirror = await repo(tenant, p.company, p.commerceApp, 'orders-mirror', ids.alice);
  ids.bobRepo = await repo(bobTenant, bp.company, bp.commerceApp, 'orders', ids.bob);

  // The same revision rebuilt: twice with identical bytes (D1), once elsewhere with other bytes.
  builds.first = await build(alice, h, p.commerceApp, ids.repo, R, D1, 'CI');
  builds.rebuild = await build(alice, h, p.commerceApp, ids.repo, R, D1, 'CI');
  builds.mirror = await build(alice, h, p.commerceApp, ids.mirror, R, D2, 'Mirror CI');
  builds.other = await build(alice, h, p.commerceApp, ids.repo, R2, D2, 'CI');
  // Another tenant built the identical commit with the identical digest.
  builds.bob = await build(bob, bh, bp.commerceApp, ids.bobRepo, R, D1, 'CI');

  ids.deployment = Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment: 'development', artifactId: builds.first.artifacts[0]!.id },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  ids.bobDeployment = Deployment.parse(
    (
      await bob
        .post(
          `/v1/applications/${bp.commerceApp}/deployments`,
          { environment: 'development', artifactId: builds.bob.artifacts[0]!.id },
          bh,
        )
        .expect(201)
    ).body,
  ).id;

  // A run of a task (the worker is not needed to find it).
  const agent = async (t: string, company: string, by: string) =>
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
         VALUES ($1,$2,'dev','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
        [t, company, `sha256:${'a'.repeat(64)}`, by],
      )
    ).rows[0]!.id;
  const run = async (
    t: string,
    company: string,
    project: string,
    task: string,
    agentId: string,
    by: string,
  ) =>
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, ended_at)
         VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,'failed','failed',now()) RETURNING id`,
        [t, company, project, task, agentId, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, by],
      )
    ).rows[0]!.id;
  const task = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.commerceProject}/tasks`, { title: 'Nightly ledger export' }, h)
        .expect(201)
    ).body,
  );
  ids.task = task.id;
  ids.run = await run(
    tenant,
    p.company,
    p.commerceProject,
    task.id,
    await agent(tenant, p.company, ids.alice),
    ids.alice,
  );
  const bobTask = Task.parse(
    (
      await bob
        .post(`/v1/projects/${bp.commerceProject}/tasks`, { title: 'Their export' }, bh)
        .expect(201)
    ).body,
  );
  ids.bobRun = await run(
    bobTenant,
    bp.company,
    bp.commerceProject,
    bobTask.id,
    await agent(bobTenant, bp.company, ids.bob),
    ids.bob,
  );

  // An old approval with 205 newer requests after it, and a legacy target its title cannot render.
  ids.vintage = await approval(
    p.company,
    'pull_request.merge',
    merge('vintage-ledger', 41),
    '2026-01-01T00:00:00Z',
  );
  ids.legacy = await approval(
    p.company,
    'deployment.promote',
    { deploymentId: randomUUID() },
    '2026-01-02T00:00:00Z',
  );
  await db.su.query(
    `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest, requested_by_type, requested_by_id, reason, policy_version, required_approvals, approver_role, expires_at, correlation_id, created_at)
     SELECT $1, $2, 'pull_request.merge',
            jsonb_build_object('pullRequestId', gen_random_uuid(), 'repositoryId', gen_random_uuid(),
              'owner', 'acme', 'repo', 'filler', 'number', n, 'headSha', repeat('d', 40), 'baseBranch', 'main'),
            'sha256:' || lpad(to_hex(n), 64, '0'), 'human', $3, 'r', 0, 1, 'admin',
            now() + interval '1 day', gen_random_uuid(), now() - make_interval(secs => 300 - n)
       FROM generate_series(1, 205) n`,
    [tenant, p.company, ids.alice],
  );
});
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('exact identifiers', () => {
  it('finds a run by its id and opens that run', async () => {
    const page = await ok(alice, ids.run!.toUpperCase());
    expect(page.items).toEqual([
      expect.objectContaining({
        kind: 'run',
        id: ids.run,
        title: 'Run of Nightly ledger export',
        match: 'exact',
        identifier: 'id',
        context: expect.objectContaining({ projectId: p.commerceProject }),
      }),
    ]);
    const r = AgentRun.parse((await alice.get(`/v1/agent-runs/${ids.run}`, h).expect(200)).body);
    expect(r.id).toBe(ids.run);
  });

  it('never finds runs or builds by title text', async () => {
    const page = await ok(alice, 'Run of Nightly');
    expect(page.items.filter((i) => i.kind === 'run' || i.kind === 'build')).toEqual([]);
    expect((await ok(alice, 'CI', tenant, '&kind=build')).items).toEqual([]);
  });

  it('finds a deployment and every build of a full commit SHA, each with its repository', async () => {
    const page = await ok(alice, R.toUpperCase());
    const got = page.items.map((i) => [i.kind, i.id, i.identifier]);
    expect(got).toEqual(
      expect.arrayContaining([
        ['deployment', ids.deployment, 'revision'],
        ['build', builds.first.id, 'revision'],
        ['build', builds.rebuild.id, 'revision'],
        ['build', builds.mirror.id, 'revision'],
      ]),
    );
    expect(page.items).toHaveLength(4);
    const b = page.items.filter((i) => i.kind === 'build');
    // Three identities survive: distinct titles, the repository tells the mirror apart.
    expect(new Set(b.map((i) => i.title)).size).toBe(3);
    expect(b.find((i) => i.id === builds.mirror.id)?.context).toMatchObject({
      applicationId: p.commerceApp,
      repositoryId: ids.mirror,
      repositoryName: 'acme/orders-mirror',
    });
    expect(b.find((i) => i.id === builds.first.id)?.context.repositoryName).toBe('acme/orders');
    // The deployment's own page is the record selected.
    const d = Deployment.parse(
      (await alice.get(`/v1/deployments/${ids.deployment}`, h).expect(200)).body,
    );
    expect(d.revision).toBe(R);
  });

  it('lists both builds that recorded one digest, and the deployment of it', async () => {
    const page = await ok(alice, D1);
    expect(page.items.map((i) => [i.kind, i.id]).sort()).toEqual(
      [
        ['build', builds.first.id],
        ['build', builds.rebuild.id],
        ['deployment', ids.deployment],
      ].sort(),
    );
    expect(page.items.every((i) => i.identifier === 'digest' && i.match === 'exact')).toBe(true);
    // Each opens on its own build record, not the newest one of the digest.
    for (const id of [builds.first.id, builds.rebuild.id]) {
      const got = Build.parse((await alice.get(`/v1/builds/${id}`, h).expect(200)).body);
      expect(got.id).toBe(id);
      expect(got.artifacts[0]!.digest).toBe(D1);
    }
  });

  it('finds a build by its id', async () => {
    const page = await ok(alice, builds.mirror.id);
    expect(page.items).toEqual([
      expect.objectContaining({ kind: 'build', id: builds.mirror.id, identifier: 'id' }),
    ]);
  });

  it('returns nothing for an unknown digest or a SHA nobody built', async () => {
    expect((await ok(alice, UNKNOWN)).items).toEqual([]);
    expect((await ok(alice, '0'.repeat(40))).items).toEqual([]);
  });

  it('pages the builds of one SHA with a kind cursor, newest first', async () => {
    const first = await ok(alice, R, tenant, '&kind=build&limit=2');
    expect(first.items).toHaveLength(2);
    const second = await ok(
      alice,
      R,
      tenant,
      `&kind=build&limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
    );
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.items, ...second.items].map((i) => i.id))).toEqual(
      new Set([builds.first.id, builds.rebuild.id, builds.mirror.id]),
    );
  });

  it('treats wildcard characters literally, and short SHAs as title text', async () => {
    // `_` is not a wildcard: 11 characters of R then `_` does not match R's 12-character prefix.
    expect((await ok(alice, `${R.slice(0, 11)}_`, tenant, '&kind=deployment')).items).toEqual([]);
    expect((await ok(alice, '%%', tenant, '&kind=deployment')).items).toEqual([]);
    expect((await ok(alice, `sha256:${'e1'.repeat(31)}%%`)).items).toEqual([]);
    // A 12-character SHA prefix is the deployment title's revision.
    expect(
      (await ok(alice, R.slice(0, 12), tenant, '&kind=deployment')).items.map((i) => i.id),
    ).toEqual([ids.deployment]);
  });
});

describe('approval titles', () => {
  it('finds an approval older than 200 newer requests by its title', async () => {
    const page = await ok(alice, 'vintage-ledger#41');
    expect(page.items).toEqual([
      expect.objectContaining({
        kind: 'approval',
        id: ids.vintage,
        title: `Merge acme/vintage-ledger#41 at ${'c'.repeat(12)} into main`,
        match: 'contains',
        identifier: null,
      }),
    ]);
  });

  it('matches a legacy target by the same fallback title the approval center shows', async () => {
    const shown = ApprovalRequest.parse(
      (
        await client(native.publicUrl, 'alice@alpha.test')
          .get(`/v1/approval-requests/${ids.legacy}`, h)
          .expect(200)
      ).body,
    );
    expect(shown.title).toBe('Promote a deployment (earlier request format)');
    const page = await ok(alice, 'earlier request format');
    expect(page.items.map((i) => [i.kind, i.id, i.title])).toEqual([
      ['approval', ids.legacy, shown.title],
    ]);
  });

  it('still caps each kind at five without a kind, and pages approvals with one', async () => {
    const mixed = await ok(alice, 'acme/filler');
    expect(mixed.items.filter((i) => i.kind === 'approval')).toHaveLength(5);
    const paged = await ok(alice, 'acme/filler', tenant, '&kind=approval');
    expect(paged.items).toHaveLength(25);
    expect(paged.nextCursor).not.toBeNull();
  });
});

describe('isolation (negative)', () => {
  it("never returns another tenant's run, build or deployment, even for an identical SHA and digest", async () => {
    expect((await ok(alice, ids.bobRun!)).items).toEqual([]);
    expect((await ok(alice, builds.bob.id)).items).toEqual([]);
    const shared = await ok(alice, R);
    expect(shared.items.map((i) => i.id)).not.toContain(builds.bob.id);
    expect(shared.items.map((i) => i.id)).not.toContain(ids.bobDeployment);
    // Bob's own search sees only his records for the same identifiers.
    const theirs = await ok(bob, D1, bobTenant);
    expect(theirs.items.map((i) => i.id).sort()).toEqual([builds.bob.id, ids.bobDeployment].sort());
    // Opening another tenant's build by id is the uniform 404.
    await alice.get(`/v1/builds/${builds.bob.id}`, h).expect(404);
    await bob.get(`/v1/builds/${builds.first.id}`, bh).expect(404);
  });

  it('answers a non-member probing the tenant with the uniform 404', async () => {
    const r = await bob.at(native.publicUrl).get(`/v1/tenants/${tenant}/search?q=${R}`).expect(404);
    expect(r.body.code).toBe('not_found');
  });

  it('rejects a malformed build id', async () => {
    const r = await alice.get('/v1/builds/not-a-uuid', h).expect(400);
    expect(r.body.code).toBe('validation_failed');
  });
});
