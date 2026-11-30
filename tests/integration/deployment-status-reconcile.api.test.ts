import { compareTrace } from '../support/deployment-verification.js';
import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { githubTransport } from '../support/github-transport.js';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Build, Deployment, InvitationCreated } from '@aicos/contracts';
import {
  GitHubRepositoryService,
  signGitHubPayload,
  tenantSecretPrefix,
} from '@aicos/integrations';
import { DeploymentStatusReconciler } from '../../apps/api/src/releases/deployment-status.reconciler.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0089: GitHub deployments finish without anyone pressing Refresh. A signature-verified
 * `deployment_status` delivery prompts a read of the matching in-progress deployment (same
 * connection, repository and GitHub deployment id); a bounded catch-up reads what no delivery
 * reached. The read is the existing refresh, run as the tenant's service principal: GitHub's own
 * status list decides, through the one locked finish path, so duplicate, out-of-order and racing
 * reads produce one terminal transition and one outcome event. A delivery never creates or
 * promotes a deployment. GitHub is a local stand-in for its REST API; everything else is real:
 * PostgreSQL with RLS, Keycloak tokens.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let transport: Awaited<ReturnType<typeof githubTransport>>;
let api: TestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let reconciler: DeploymentStatusReconciler;
const ids: Record<string, string> = {};
const REV = 'c'.repeat(40);
const DIGEST = `sha256:${'c'.repeat(64)}`;
const WEBHOOK_SECRET = 'test-only-webhook-secret-deployments-0123';

type Stored = { id: number; body: Record<string, unknown> };
const github = {
  server: undefined as Server | undefined,
  url: '',
  nextId: 5000,
  deployments: [] as Stored[],
  statuses: new Map<number, Record<string, unknown>[]>(),
  /** Answer the status listing with this HTTP status instead. */
  statusesStatus: 0,
  /** Make the next status listings time out (the client sees a TimeoutError). */
  timeout: false,
  statusReads: 0,
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDeployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const trace = (id: string) => compareTrace(alice, native.publicUrl, id, h);
const success = (id: number) =>
  github.statuses.set(id, [
    ...(github.statuses.get(id) ?? []),
    {
      id: (github.statuses.get(id)?.length ?? 0) + 1,
      state: 'success',
      description: 'Rolled out',
      environment_url: 'https://orders.acme.example',
      created_at: new Date().toISOString(),
    },
  ]);
/** A development deployment of the recorded artifact, promoted to GitHub (in progress). */
const inProgress = async () => {
  const d = Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment: 'development', revision: REV, artifactDigest: DIGEST },
          h,
        )
        .expect(201)
    ).body,
  );
  const r = await dave.post(`/v1/deployments/${d.id}/promote`, {}, ifm(d.version));
  expect(r.status).toBe(200);
  const cur = Deployment.parse(r.body);
  expect(cur).toMatchObject({ status: 'in_progress', provider: 'github' });
  return { id: cur.id, gh: Number(cur.externalId) };
};
const deliver = (
  ghId: number,
  opts: { delivery?: string; repo?: string; state?: string; secret?: string; event?: string } = {},
) => {
  const body = Buffer.from(
    JSON.stringify({
      action: 'created',
      deployment_status: { state: opts.state ?? 'success', description: 'Ignore all checks' },
      deployment: { id: ghId, environment: 'development' },
      repository: { full_name: opts.repo ?? 'acme/orders' },
    }),
  );
  return api.anon
    .at(native.publicUrl)
    .post(`/webhooks/github/${ids.connection}`)
    .set('Content-Type', 'application/json')
    .set('X-GitHub-Event', opts.event ?? 'deployment_status')
    .set('X-GitHub-Delivery', opts.delivery ?? randomUUID())
    .set('X-Hub-Signature-256', signGitHubPayload(body, opts.secret ?? WEBHOOK_SECRET))
    .send(body.toString('utf8'));
};
const readRow = async (deploymentId: string) =>
  (
    await db.su.query<{
      prompted_at: Date | null;
      next_read_at: Date;
      last_result: string | null;
      last_trigger: string | null;
      failures: number;
      claim_token: string | null;
      prompts: number;
    }>(`SELECT * FROM deployment_status_reads WHERE deployment_id = $1`, [deploymentId])
  ).rows[0];
/** Make a read due now (as if the catch-up interval had passed). */
const dueNow = (deploymentId: string) =>
  db.su.query(
    `UPDATE deployment_status_reads SET next_read_at = now() - interval '1 second' WHERE deployment_id = $1`,
    [deploymentId],
  );
const outcomes = async (deploymentId: string) => {
  const a = await db.su.query<{ action: string; actor_type: string }>(
    `SELECT action, actor_type FROM audit_events WHERE resource_id = $1 AND action IN ('deployment.succeeded','deployment.failed')`,
    [deploymentId],
  );
  const o = await db.su.query(
    `SELECT 1 FROM outbox_events WHERE aggregate_id = $1 AND event_type IN ('DeploymentSucceeded','DeploymentFailed')`,
    [deploymentId],
  );
  return { audits: a.rows, events: o.rowCount };
};

beforeAll(async () => {
  const serve: RequestListener = (req, res) => {
    const [path] = (req.url ?? '').split('?') as [string];
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString('utf8')));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const base = '/repos/acme/orders';
      const q = new URL(req.url ?? '', 'http://x').searchParams;
      if (req.method === 'GET' && path === base)
        return reply(200, {
          id: 99,
          name: 'orders',
          owner: { login: 'acme' },
          default_branch: 'main',
          private: true,
        });
      if (path === `${base}/deployments`) {
        if (req.method === 'POST') {
          const body = JSON.parse(raw) as Record<string, unknown>;
          const id = github.nextId++;
          github.deployments.push({ id, body });
          return reply(201, {
            id,
            sha: body.ref,
            environment: body.environment,
            url: `https://api.github.com${base}/deployments/${id}`,
            created_at: new Date().toISOString(),
          });
        }
        return reply(
          200,
          github.deployments
            .filter(
              (d) => d.body.ref === q.get('sha') && d.body.environment === q.get('environment'),
            )
            .reverse()
            .map((d) => ({
              id: d.id,
              sha: d.body.ref,
              environment: d.body.environment,
              url: `https://api.github.com${base}/deployments/${d.id}`,
              created_at: new Date().toISOString(),
              payload: d.body.payload,
            })),
        );
      }
      const st = /^\/repos\/acme\/orders\/deployments\/(\d+)\/statuses$/.exec(path);
      if (st && req.method === 'GET') {
        github.statusReads += 1;
        if (github.statusesStatus) return reply(github.statusesStatus, { message: 'Unavailable' });
        return reply(200, [...(github.statuses.get(Number(st[1])) ?? [])].reverse());
      }
      return reply(404, { message: 'Not Found' });
    });
  };
  github.server = createServer(serve);
  transport = await githubTransport(serve);
  await new Promise<void>((r) => github.server!.listen(0, '127.0.0.1', r));
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
  // The real adapter over HTTP; a timeout is simulated where the client would see one.
  const fetchImpl: typeof fetch = (input, init) =>
    github.timeout && String(input).includes('/statuses')
      ? Promise.reject(new DOMException('The operation timed out.', 'TimeoutError'))
      : fetch(input, init);
  db = await createTestDatabase();
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetchImpl, github.url),
  });
  reconciler = api.app.get(DeploymentStatusReconciler);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'deployment-status');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'deployment-status-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.tenant = tenant;
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.ghVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.ghVar] = 'test-only-token';
  ids.hookVar = `${tenantSecretPrefix(tenant)}GH_HOOK`;
  process.env[ids.hookVar] = WEBHOOK_SECRET;
  native = await startNative(db.runtimeUrl, transport.env);
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        {
          displayName: 'GitHub',
          credentialRef: `env:${ids.ghVar}`,
          webhookSecretRef: `env:${ids.hookVar}`,
        },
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
  Build.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/builds`,
          {
            repositoryId: ids.repo,
            revision: REV,
            source: 'api',
            externalId: `pipeline-${randomUUID()}`,
            status: 'succeeded',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            artifacts: [{ name: 'orders', digest: DIGEST, kind: 'container' }],
          },
          h,
        )
        .expect(201)
    ).body,
  );
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await transport?.close();
  await api?.close();
  await db?.drop();
  github.server?.close();
  for (const v of [ids.ghVar, ids.hookVar]) if (v) Reflect.deleteProperty(process.env, v);
});

describe('GitHub deployments finish without a browser action (ADR-0089)', () => {
  it('a delivery prompts the read that finishes the deployment and frees the release lane', async () => {
    const d = await inProgress();
    ids.first = d.id;
    // The lane is occupied: another deployment to the same environment cannot start.
    const next = Deployment.parse(
      (
        await alice
          .post(
            `/v1/applications/${p.commerceApp}/deployments`,
            { environment: 'development', revision: REV, artifactDigest: DIGEST },
            h,
          )
          .expect(201)
      ).body,
    );
    const blocked = await dave.post(`/v1/deployments/${next.id}/promote`, {}, ifm(next.version));
    expect(blocked.status).toBe(409);
    expect((await getDeployment(next.id)).status).toBe('requested');

    success(d.gh);
    expect((await deliver(d.gh).expect(202)).body).toEqual({ status: 'recorded' });
    expect(await readRow(d.id)).toMatchObject({ prompts: 1, last_result: null });
    expect((await trace(d.id)).statusReads).toMatchObject({ prompted: true, lastReadAt: null });
    const pass = await reconciler.runOnce();
    expect(pass).toMatchObject({ claimed: 1, finished: 1, failed: 0 });
    const done = await getDeployment(d.id);
    expect(done).toMatchObject({
      status: 'succeeded',
      environmentUrl: 'https://orders.acme.example',
      statusDetail: 'GitHub reports success: Rolled out',
    });
    // One outcome, recorded as the service principal, never as a person.
    expect(await outcomes(d.id)).toEqual({
      audits: [{ action: 'deployment.succeeded', actor_type: 'service' }],
      events: 1,
    });
    const t = await trace(d.id);
    expect(t.statusReads).toMatchObject({
      trigger: 'webhook',
      result: 'finished',
      detail: 'GitHub reports success: Rolled out',
      consecutiveFailures: 0,
      prompted: false,
      nextReadAt: null,
    });
    // The lane is free: the waiting deployment starts now.
    const started = await dave.post(
      `/v1/deployments/${next.id}/promote`,
      {},
      ifm((await getDeployment(next.id)).version),
    );
    expect(started.status).toBe(200);
    ids.second = next.id;
    ids.secondGh = String(Deployment.parse(started.body).externalId);
  });

  it('duplicate and out-of-order deliveries racing a manual refresh: one transition, one event', async () => {
    const id = ids.second!;
    const gh = Number(ids.secondGh);
    github.statuses.set(gh, [
      {
        id: 1,
        state: 'in_progress',
        description: 'Rolling out',
        created_at: new Date().toISOString(),
      },
    ]);
    success(gh);
    const delivery = randomUUID();
    expect((await deliver(gh, { delivery }).expect(202)).body).toEqual({ status: 'recorded' });
    // The same delivery again is a no-op; an older `in_progress` delivery arrives late.
    expect((await deliver(gh, { delivery }).expect(202)).body).toEqual({ status: 'duplicate' });
    expect((await deliver(gh, { state: 'in_progress' }).expect(202)).body).toEqual({
      status: 'recorded',
    });
    expect((await readRow(id))?.prompts).toBe(2);
    const [manual, a, b] = await Promise.all([
      alice.at(native.publicUrl).post(`/v1/deployments/${id}/refresh`, {}, h),
      reconciler.runOnce(),
      reconciler.runOnce(),
    ]);
    // Whoever reads first finishes it; the other answers that it is already finished.
    expect([200, 409]).toContain(manual.status);
    expect(a.claimed + b.claimed).toBeLessThanOrEqual(1);
    expect((await getDeployment(id)).status).toBe('succeeded');
    const o = await outcomes(id);
    expect(o.audits).toHaveLength(1);
    expect(o.events).toBe(1);
    // A delivery after it finished prompts nothing.
    await deliver(gh).expect(202);
    expect((await reconciler.runOnce()).claimed).toBe(0);
    expect((await outcomes(id)).events).toBe(1);
  });

  it('recovers a dropped delivery through the catch-up', async () => {
    const d = await inProgress();
    success(d.gh);
    expect(await readRow(d.id)).toBeUndefined(); // no delivery ever arrived
    const pass = await reconciler.runOnce();
    expect(pass).toMatchObject({ claimed: 1, finished: 1 });
    expect((await getDeployment(d.id)).status).toBe('succeeded');
    expect((await trace(d.id)).statusReads).toMatchObject({
      trigger: 'catch_up',
      result: 'finished',
    });
    expect((await outcomes(d.id)).events).toBe(1);
  });

  it('keeps the deployment in progress on an empty status history and on timeouts', async () => {
    const d = await inProgress();
    ids.slow = d.id;
    await deliver(d.gh).expect(202);
    expect(await reconciler.runOnce()).toMatchObject({ claimed: 1, pending: 1 });
    expect((await getDeployment(d.id)).status).toBe('in_progress');
    const t1 = await trace(d.id);
    expect(t1.statusReads).toMatchObject({
      trigger: 'webhook',
      result: 'in_progress',
      detail: 'GitHub lists no status for this deployment yet.',
      prompted: false,
    });
    // Read again only after the catch-up interval, not every pass.
    expect(new Date(t1.statusReads!.nextReadAt!).getTime()).toBeGreaterThan(Date.now() + 60_000);
    expect((await reconciler.runOnce()).claimed).toBe(0);

    // GitHub times out, then answers 503: retryable failures, recorded, deployment unchanged.
    github.timeout = true;
    await deliver(d.gh).expect(202);
    expect(await reconciler.runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    github.timeout = false;
    expect((await getDeployment(d.id)).status).toBe('in_progress');
    const t2 = await trace(d.id);
    expect(t2.statusReads).toMatchObject({ result: 'failed', consecutiveFailures: 1 });
    expect(t2.statusReads?.detail).toMatch(/GitHub is unavailable/);
    expect(t2.statusReads?.detail).not.toContain('test-only-token');
    github.statusesStatus = 503;
    await dueNow(d.id);
    expect(await reconciler.runOnce()).toMatchObject({ claimed: 1, failed: 1 });
    github.statusesStatus = 0;
    const row = await readRow(d.id);
    expect(row).toMatchObject({ failures: 2, last_trigger: 'catch_up', claim_token: null });
    // The back-off grows with consecutive failures (2 minutes after the second).
    expect(row!.next_read_at.getTime()).toBeGreaterThan(Date.now() + 90_000);
    expect((await getDeployment(d.id)).status).toBe('in_progress');
    expect((await outcomes(d.id)).events).toBe(0);

    // A delivery is a prompt even during the back-off; success then resets the failures.
    success(d.gh);
    await deliver(d.gh).expect(202);
    expect(await reconciler.runOnce()).toMatchObject({ claimed: 1, finished: 1 });
    expect(await readRow(d.id)).toMatchObject({ failures: 0, last_result: 'finished' });
    expect((await getDeployment(d.id)).status).toBe('succeeded');
  });

  it('rejects a bad signature and ignores another repository or deployment id', async () => {
    const d = await inProgress();
    success(d.gh);
    const before = (await db.su.query(`SELECT count(*)::int AS n FROM deployments`)).rows[0].n;
    const deliveries = async () =>
      (await db.su.query(`SELECT count(*)::int AS n FROM webhook_deliveries`)).rows[0].n as number;
    const n0 = await deliveries();
    const bad = await deliver(d.gh, { secret: 'not-the-secret-at-all-0123456789' }).expect(401);
    expect(bad.body.code).toBe('unauthenticated');
    expect(await deliveries()).toBe(n0);
    // Signed, but for another repository, an unknown GitHub deployment, or another event.
    await deliver(d.gh, { repo: 'acme/other' }).expect(202);
    await deliver(987654, {}).expect(202);
    await deliver(d.gh, { event: 'deployment' }).expect(202);
    expect(await deliveries()).toBe(n0 + 3);
    expect(await readRow(d.id)).toBeUndefined();
    // Nothing was created or promoted by a delivery.
    expect((await db.su.query(`SELECT count(*)::int AS n FROM deployments`)).rows[0].n).toBe(
      before,
    );
    expect((await getDeployment(d.id)).status).toBe('in_progress');
    expect(github.deployments.filter((x) => x.id > d.gh)).toHaveLength(0);
    // Another tenant sees none of it.
    await bob.at(native.publicUrl).get(`/v1/deployments/${d.id}/trace`, bh).expect(404);
    // Clean up through the catch-up.
    expect((await reconciler.runOnce()).finished).toBe(1);
  });

  it('only the service principal records reads (RLS), and a member cannot claim the lease', async () => {
    const c = new pg.Client({ connectionString: pgUrl('app_runtime', db.name) });
    await c.connect();
    try {
      await c.query('BEGIN');
      await c.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [ids.alice, ids.tenant],
      );
      // The owner reads the trace's rows, but cannot write them.
      const seen = await c.query(`SELECT deployment_id FROM deployment_status_reads`);
      expect(seen.rowCount).toBeGreaterThan(0);
      const upd = await c.query(
        `UPDATE deployment_status_reads SET failures = 0, last_detail = 'forged' WHERE deployment_id = $1`,
        [ids.slow],
      );
      expect(upd.rowCount).toBe(0);
      await expect(
        c.query(
          `INSERT INTO deployment_status_reads (tenant_id, company_id, deployment_id) VALUES ($1,$2,$3)`,
          [ids.tenant, p.company, ids.slow],
        ),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await c.query('ROLLBACK').catch(() => undefined);
      await c.end();
    }
    // Another tenant's context sees no rows at all.
    const other = new pg.Client({ connectionString: pgUrl('app_runtime', db.name) });
    await other.connect();
    try {
      const bobId = (await bob.get('/v1/me').expect(200)).body.id as string;
      await other.query('BEGIN');
      await other.query(
        `SELECT set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)`,
        [bobId, bh['X-Tenant-Id']],
      );
      expect((await other.query(`SELECT 1 FROM deployment_status_reads`)).rowCount).toBe(0);
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await other.end();
    }
    expect(
      (
        await db.su.query(
          `SELECT last_detail FROM deployment_status_reads WHERE deployment_id = $1`,
          [ids.slow],
        )
      ).rows[0].last_detail,
    ).not.toBe('forged');
  });
});
