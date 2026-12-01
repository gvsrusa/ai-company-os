import { githubTransport } from '../support/github-transport.js';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  ApprovalRequest,
  Deployment,
  DeploymentLiveRelease,
  InvitationCreated,
} from '@aicos/contracts';
import { canonicalJson } from '@aicos/domain';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0084: a forward production approval is bound to the release it will replace, and a
 * promotion adopts an external GitHub deployment only from a complete, unique lookup.
 *
 * GitHub is a local stand-in for its REST API (paged deployments listing, newest first); the
 * real adapter talks HTTP to it. Everything else is real: PostgreSQL with RLS, Keycloak tokens.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const R1 = sha('1');
const R2 = sha('2');
const R3 = sha('3');
const DEV = sha('7');

type Stored = { id: number; body: Record<string, unknown> };
/** GitHub stand-in for acme/orders. */
const github = {
  server: undefined as Server | undefined,
  url: '',
  nextId: 7000,
  deployments: [] as Stored[],
  statuses: new Map<number, Record<string, unknown>[]>(),
  /** Every write (POST) the platform sent. */
  writes: [] as string[],
  /** Create the deployment but answer 503, as if the response were lost. */
  loseResponse: false,
  /** Fail this listing page (status 500). */
  failPage: 0,
};
const creates = () => github.writes.filter((w) => w === 'POST /repos/acme/orders/deployments');
const noise = (n: number, ref: string, environment: string) => {
  for (let i = 0; i < n; i += 1)
    github.deployments.push({
      id: github.nextId++,
      body: { ref, environment, payload: { pipeline: 'other', run: i } },
    });
};

const ifm = (v: number, hh = h) => ({ ...hh, 'If-Match': `"${v}"` });
const getDeployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const getApproval = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const liveRelease = async (id: string) =>
  DeploymentLiveRelease.parse(
    await compareApiRead(migrated.get(alice)!, alice, `/v1/deployments/${id}/live-release`, h),
  );
/** Records a succeeded build of the revision with one artifact. */
const recordBuild = async (revision: string, digest: string, app = p.commerceApp) => {
  await alice
    .post(
      `/v1/applications/${app}/builds`,
      {
        repositoryId: app === p.commerceApp ? ids.repo : ids.analyticsRepo,
        revision,
        source: 'api',
        externalId: `pipeline-${randomUUID()}`,
        name: 'release',
        status: 'succeeded',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        finishedAt: new Date().toISOString(),
        artifacts: [{ name: 'orders', digest, kind: 'container' }],
      },
      h,
    )
    .expect(201);
};
const request = async (
  environment: string,
  revision: string,
  artifactDigest: string,
  app = p.commerceApp,
) =>
  Deployment.parse(
    (
      await alice
        .post(`/v1/applications/${app}/deployments`, { environment, revision, artifactDigest }, h)
        .expect(201)
    ).body,
  );
/** Carol asks; alice approves unless `decide` is false. */
const askApproval = async (deploymentId: string, decide = true) => {
  const r = await carol.post(
    `/v1/companies/${p.company}/approval-requests`,
    { action: 'deployment.promote', target: { deploymentId }, reason: 'Release' },
    h,
  );
  if (r.status !== 201) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  const req = ApprovalRequest.parse(r.body);
  if (decide)
    await alice
      .post(
        `/v1/approval-requests/${req.id}/decisions`,
        { decision: 'approve', reason: 'checked' },
        ifm(req.version),
      )
      .expect(200);
  return req;
};
const promote = async (id: string, status = 200) =>
  carol
    .post(`/v1/deployments/${id}/promote`, {}, ifm((await getDeployment(id)).version))
    .expect(status);
/** The deploying pipeline reports success on GitHub; the platform reads it. */
const goLive = async (id: string) => {
  const d = await getDeployment(id);
  if (d.provider === 'none') {
    await alice
      .post(`/v1/deployments/${id}/report`, { outcome: 'succeeded' }, ifm(d.version))
      .expect(200);
    return;
  }
  github.statuses.set(Number(d.externalId), [
    {
      id: 1,
      state: 'success',
      description: 'Rolled out',
      environment_url: null,
      log_url: null,
      created_at: new Date().toISOString(),
    },
  ]);
  const live = Deployment.parse(
    (await alice.post(`/v1/deployments/${id}/refresh`, {}, h).expect(200)).body,
  );
  expect(live.status).toBe('succeeded');
};
const deploy = async (environment: string, revision: string, digest: string, app?: string) => {
  const d = await request(environment, revision, digest, app);
  if (environment === 'production') await askApproval(d.id);
  await promote(d.id);
  await goLive(d.id);
  return d.id;
};
/** The production deployment live now, as the platform reads it. */
const liveId = async (anyProd: string) => (await liveRelease(anyProd)).live?.deploymentId ?? null;

let transport: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  github.server = createServer((req, res) => {
    const [path, query = ''] = (req.url ?? '').split('?') as [string, string?];
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method !== 'GET') github.writes.push(`${req.method} ${path}`);
      const base = '/repos/acme/orders';
      if (req.method === 'GET' && path === base)
        return reply(200, {
          id: 99,
          name: 'orders',
          owner: { login: 'acme' },
          default_branch: 'main',
          private: true,
        });
      if (req.method === 'POST' && path === `${base}/deployments`) {
        const body = JSON.parse(raw) as Record<string, unknown>;
        const id = github.nextId++;
        github.deployments.push({ id, body });
        if (github.loseResponse) return reply(503, { message: 'Service Unavailable' });
        return reply(201, {
          id,
          sha: body.ref,
          environment: body.environment,
          url: `https://api.github.com/repos/acme/orders/deployments/${id}`,
          created_at: new Date().toISOString(),
        });
      }
      if (req.method === 'GET' && path === `${base}/deployments`) {
        const q = new URLSearchParams(query);
        const per = Number(q.get('per_page') ?? 30);
        const page = Number(q.get('page') ?? 1);
        if (github.failPage && page === github.failPage)
          return reply(500, { message: 'Server Error' });
        const all = github.deployments
          .filter((d) => d.body.ref === q.get('sha') && d.body.environment === q.get('environment'))
          .reverse();
        return reply(
          200,
          all.slice((page - 1) * per, page * per).map((d) => ({
            id: d.id,
            sha: d.body.ref,
            environment: d.body.environment,
            url: `https://api.github.com/repos/acme/orders/deployments/${d.id}`,
            repository_url: 'https://api.github.com/repos/acme/orders',
            created_at: new Date().toISOString(),
            payload: d.body.payload,
          })),
        );
      }
      const st = /^\/repos\/acme\/orders\/deployments\/(\d+)\/statuses$/.exec(path);
      if (st && req.method === 'GET')
        return reply(200, [...(github.statuses.get(Number(st[1])) ?? [])].reverse());
      return reply(404, { message: 'Not Found' });
    });
  });
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  db = await createTestDatabase();
  transport = await githubTransport((req, res) => {
    github.server!.emit('request', req, res);
  });
  native = await startNative(db.runtimeUrl, transport.env);
  api = await startRustApi(db, {
    env: transport.env,
  });
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  const tenant = await createTenant(alice, 'promotion-replaces');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'promotion-replaces-other') };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;

  const ref = `env:${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ref.slice(4)] = 'test-only-token';
  await api.restart();
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: ref },
        h,
      )
      .expect(201)
  ).body.id;
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [ids.connection],
  );
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  // The second application deploys from a local git repository (provider none).
  ids.analyticsRepo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','analytics','local_git','file:///srv/git/acme/analytics',$4) RETURNING id`,
      [tenant, p.company, p.analyticsApp, ids.alice],
    )
  ).rows[0]!.id;
  await recordBuild(R1, dg('a'));
  await recordBuild(R2, dg('b'));
  await recordBuild(R3, dg('c'));
  await recordBuild(R1, dg('a'), p.analyticsApp);
});

afterAll(async () => {
  await transport?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  github.server?.close();
});

describe('a production approval is bound to the release it replaces (ADR-0084)', () => {
  it('binds an explicit first launch; of two first-launch approvals only the first applies', async () => {
    const b1 = await request('production', R1, dg('a'));
    const b2 = await request('production', R2, dg('b'));
    const a1 = await askApproval(b1.id);
    const a2 = await askApproval(b2.id);
    expect(a1.target).toMatchObject({ deploymentId: b1.id, replaces: null });
    expect(a1.title).toBe(
      `Promote ${R1.slice(0, 12)} (${'a'.repeat(12)}) to production, first launch`,
    );
    expect(a2.target).toMatchObject({ replaces: null });
    expect((await liveRelease(b1.id)).live).toBeNull();
    await promote(b1.id);
    await goLive(b1.id);
    const writes = github.writes.length;
    const stale = await promote(b2.id, 409);
    expect(stale.body.code).toBe('release_predecessor_stale');
    expect(stale.body.detail).toMatch(
      new RegExp(`reviewed nothing \\(a first launch\\) → ${R2.slice(0, 12)}.*${R1.slice(0, 12)}`),
    );
    expect(github.writes).toHaveLength(writes);
    expect(await getDeployment(b2.id)).toMatchObject({ status: 'requested', externalId: null });
    expect((await getApproval(a2.id)).status).toBe('failed');
    expect(await liveId(b2.id)).toBe(b1.id);
    ids.A = b1.id;
    ids.B = b2.id;
  });

  it('refuses B approved over A once hotfix C went live: zero provider writes, C stays live', async () => {
    const approvalB = await askApproval(ids.B!);
    expect(approvalB.target).toMatchObject({
      replaces: { deploymentId: ids.A, revision: R1 },
    });
    expect(approvalB.title).toMatch(new RegExp(`, replacing ${R1.slice(0, 12)}$`));
    ids.C = await deploy('production', R3, dg('c'));
    const writes = github.writes.length;
    const refused = await promote(ids.B!, 409);
    expect(refused.body.code).toBe('release_predecessor_stale');
    expect(refused.body.detail).toMatch(
      new RegExp(
        `reviewed ${R1.slice(0, 12)} → ${R2.slice(0, 12)}.*${R3.slice(0, 12)}.*is live there now.*review ${R3.slice(0, 12)} → ${R2.slice(0, 12)}`,
      ),
    );
    expect(github.writes).toHaveLength(writes);
    expect(await getDeployment(ids.B!)).toMatchObject({ status: 'requested', externalId: null });
    expect((await getApproval(approvalB.id)).status).toBe('failed');
    expect(await liveId(ids.B!)).toBe(ids.C);
    // A fresh review shows C → B.
    const fresh = await askApproval(ids.B!);
    expect(fresh.target).toMatchObject({ replaces: { deploymentId: ids.C, revision: R3 } });
    expect(fresh.title).toMatch(new RegExp(`, replacing ${R3.slice(0, 12)}$`));
    ids.freshB = fresh.id;
  });

  it('counts a redeployment of the same revision as an intervening release, also when deciding', async () => {
    // Another release asked for over C, not yet decided.
    const g = await request('production', R1, dg('a'));
    const pending = await askApproval(g.id, false);
    expect(pending.target).toMatchObject({ replaces: { deploymentId: ids.C } });
    // C's revision and artifact again, as a new deployment.
    ids.D = await deploy('production', R3, dg('c'));
    expect(await liveId(ids.B!)).toBe(ids.D);
    const writes = github.writes.length;
    const r = await promote(ids.B!, 409);
    expect(r.body.code).toBe('release_predecessor_stale');
    expect(github.writes).toHaveLength(writes);
    expect((await getApproval(ids.freshB!)).status).toBe('failed');
    // The pending request reviewed C → G; approving it now is refused and leaves it pending.
    const decide = await alice
      .post(
        `/v1/approval-requests/${pending.id}/decisions`,
        { decision: 'approve', reason: 'checked' },
        ifm(pending.version),
      )
      .expect(409);
    expect(decide.body.code).toBe('release_predecessor_stale');
    expect((await getApproval(pending.id)).status).toBe('pending');
  });

  it('stays usable when a staging release or another application goes live', async () => {
    const approval = await askApproval(ids.B!);
    expect(approval.target).toMatchObject({ replaces: { deploymentId: ids.D } });
    await deploy('staging', R1, dg('a'));
    await deploy('production', R1, dg('a'), p.analyticsApp);
    const before = creates().length;
    const r = Deployment.parse((await promote(ids.B!)).body);
    expect(r).toMatchObject({ status: 'in_progress', approvalRequestId: approval.id });
    expect(creates()).toHaveLength(before + 1);
    expect((await getApproval(approval.id)).status).toBe('executed');
    await goLive(ids.B!);
    expect(await liveId(ids.B!)).toBe(ids.B);
  });

  it('serializes a completion and a promotion in one lane: the promotion waits its turn, then is stale', async () => {
    const cp = await request('production', R3, dg('c'));
    await askApproval(cp.id);
    await promote(cp.id); // in progress on GitHub
    const e = await request('production', R1, dg('a'));
    // Approved while B is live (C' still in progress), bound to B.
    const approval = await askApproval(e.id);
    expect(approval.target).toMatchObject({ replaces: { deploymentId: ids.B } });
    // C' completes in a transaction that has not committed yet (GitHub read its success).
    const other = new pg.Client({ connectionString: db.superUrl });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query(`SELECT set_config('app.deployment_outcome', 'github', true)`);
      await other.query(
        `UPDATE deployments SET status = 'succeeded', finished_at = now(), status_detail = 'Rolled out' WHERE id = $1`,
        [cp.id],
      );
      const writes = github.writes.length;
      const busy = await promote(e.id, 409);
      expect(busy.body.code).toBe('conflict');
      expect(busy.body.detail).toMatch(/Another release change of this application in production/);
      expect(github.writes).toHaveLength(writes);
      expect((await getApproval(approval.id)).status).toBe('approved');
      await other.query('COMMIT');
    } finally {
      await other.end();
    }
    const writes = github.writes.length;
    const stale = await promote(e.id, 409);
    expect(stale.body.code).toBe('release_predecessor_stale');
    expect(github.writes).toHaveLength(writes);
    expect(await getDeployment(e.id)).toMatchObject({ status: 'requested', externalId: null });
    expect(await liveId(e.id)).toBe(cp.id);
    ids.E = e.id;
  });

  it('requires a fresh review of a legacy production approval without the binding', async () => {
    const approval = await askApproval(ids.E!);
    const legacy = { ...approval.target };
    delete legacy.replaces;
    const digest = `sha256:${createHash('sha256').update(canonicalJson(legacy)).digest('hex')}`;
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `UPDATE approval_requests SET target = $2, target_digest = $3 WHERE id = $1`,
      [approval.id, JSON.stringify(legacy), digest],
    );
    await db.su.query('COMMIT');
    const writes = github.writes.length;
    const r = await promote(ids.E!, 409);
    expect(r.body.code).toBe('release_predecessor_stale');
    expect(r.body.detail).toMatch(/needs a fresh review/);
    expect(github.writes).toHaveLength(writes);
    expect((await getApproval(approval.id)).status).toBe('failed');
    // The database refuses the same promotion even if the application skipped the check.
    await db.su.query('BEGIN');
    await expect(
      db.su.query(
        `UPDATE deployments SET status = 'approved', approval_request_id = $2, provider = 'github', started_at = now() WHERE id = $1`,
        [ids.E, approval.id],
      ),
    ).rejects.toThrow(/names the release it replaces|does not cover/);
    await db.su.query('ROLLBACK');
  });

  it('is refused by the database when the bound release is no longer live', async () => {
    const approval = await askApproval(ids.E!);
    // Bound to C' (live now); point it at B, which is not.
    const target = { ...approval.target, replaces: { deploymentId: ids.B, revision: R2 } };
    const digest = `sha256:${createHash('sha256').update(canonicalJson(target)).digest('hex')}`;
    await db.su.query('BEGIN');
    await db.su.query(`SET LOCAL session_replication_role = replica`);
    await db.su.query(
      `UPDATE approval_requests SET target = $2, target_digest = $3 WHERE id = $1`,
      [approval.id, JSON.stringify(target), digest],
    );
    await db.su.query('COMMIT');
    await db.su.query('BEGIN');
    await expect(
      db.su.query(
        `UPDATE deployments SET status = 'approved', approval_request_id = $2, provider = 'github', started_at = now() WHERE id = $1`,
        [ids.E, approval.id],
      ),
    ).rejects.toThrow(/no longer live/);
    await db.su.query('ROLLBACK');
  });

  it('hides the live release from another tenant and from non-members (404)', async () => {
    await migrated.get(bob)!.get(`/v1/deployments/${ids.B}/live-release`, bh).expect(404);
    await migrated.get(bob)!.get(`/v1/deployments/${ids.B}/live-release`, h).expect(404);
    await migrated.get(alice)!.get(`/v1/deployments/${randomUUID()}/live-release`, h).expect(404);
  });
});

describe('only a complete, unique lookup attaches a GitHub deployment (ADR-0084)', () => {
  /** Promotes once with the create response lost; `older` records sit behind it. */
  const lost = async (older: number) => {
    github.deployments = github.deployments.filter((x) => x.body.environment !== 'development');
    noise(older, DEV, 'development');
    const d = await request('development', DEV, dg('d'));
    github.loseResponse = true;
    await promote(d.id, 503);
    github.loseResponse = false;
    const created = github.deployments.at(-1)!;
    expect(created.body.payload).toMatchObject({ aicosDeploymentId: d.id });
    return { d, created };
  };
  const cleanup = async (id: string) =>
    carol
      .post(
        `/v1/deployments/${id}/abandon`,
        { reason: 'test cleanup' },
        ifm((await getDeployment(id)).version),
      )
      .expect(200);

  it('sets up a development build', async () => {
    await recordBuild(DEV, dg('d'));
  });

  it('keeps a match seen before a failed page a candidate; a retry finds a duplicate; then adopts once', async () => {
    const { d, created } = await lost(150);
    const before = creates().length;
    github.failPage = 2;
    const r = await promote(d.id, 503);
    github.failPage = 0;
    expect(r.body.code).toBe('not_ready');
    expect(r.body.detail).toMatch(
      new RegExp(`GitHub deployment ${created.id} matches.*page 2 failed.*Nothing was attached`),
    );
    expect(creates()).toHaveLength(before);
    expect(await getDeployment(d.id)).toMatchObject({
      status: 'requested',
      externalId: null,
      provider: null,
    });
    // The read-only retry reads page two: a second record for the same platform deployment.
    const dup: Stored = { id: github.nextId++, body: { ...created.body } };
    github.deployments.unshift(dup);
    const conflict = await promote(d.id, 409);
    expect(conflict.body.code).toBe('conflict');
    expect(conflict.body.detail).toMatch(
      new RegExp(`holds 2 deployments for this platform deployment \\(${created.id}, ${dup.id}\\)`),
    );
    expect(creates()).toHaveLength(before);
    expect(await getDeployment(d.id)).toMatchObject({ status: 'requested', externalId: null });
    // Reconciled: one record left; a complete read adopts it exactly once.
    github.deployments = github.deployments.filter((x) => x !== dup);
    const adopted = Deployment.parse((await promote(d.id)).body);
    expect(adopted).toMatchObject({ status: 'in_progress', externalId: String(created.id) });
    expect(adopted.statusDetail).toMatch(/found \(created by an earlier attempt\)/);
    expect(creates()).toHaveLength(before);
    await promote(d.id, 409); // not requested any more: nothing is adopted twice
    expect(creates()).toHaveLength(before);
    await cleanup(d.id);
  });

  it('still creates exactly once after a complete listing without a match', async () => {
    github.deployments = github.deployments.filter((x) => x.body.environment !== 'development');
    noise(120, DEV, 'development');
    const d = await request('development', DEV, dg('d'));
    const before = creates().length;
    const r = Deployment.parse((await promote(d.id)).body);
    expect(creates()).toHaveLength(before + 1);
    expect(r).toMatchObject({ status: 'in_progress', externalId: String(github.nextId - 1) });
    await cleanup(d.id);
  });
});
