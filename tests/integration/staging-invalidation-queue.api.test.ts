import { githubTransport } from '../support/github-transport.js';
import { compareTrace } from '../support/deployment-verification.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ApprovalRequest,
  Build,
  ChangeRecord,
  Deployment,
  DeploymentVerification,
  InvitationCreated,
  ServiceOwnershipList,
  SignalIntake,
  WorkQueuePage,
} from '@aicos/contracts';
import { tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0089: when the staging evidence the live production release was promoted on stops holding
 * after promotion (a link withdrawal, a superseding staging check), My Work shows one
 * `staging_invalidated` item — release, original check and reason, linking to the production
 * verification action and the staging evidence — routed like other live-release items (the
 * on-call person, else admins and owners). It closes when the release is superseded or a
 * production check addresses exactly that invalidation; a later invalidation is a new item.
 * Nothing is stored for the item and deployment status never changes because of it. GitHub is a
 * local stand-in; everything else is real: PostgreSQL with RLS, Keycloak tokens.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member, on call
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const R0 = sha('0');
const R1 = sha('1');
const soon = () => new Date(Date.now() + 1000).toISOString();

const github = {
  server: undefined as Server | undefined,
  url: '',
  nextId: 8000,
  deployments: [] as { id: number; body: Record<string, unknown> }[],
  statuses: new Map<number, Record<string, unknown>[]>(),
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDeployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const trace = (id: string) => compareTrace(alice, native.publicUrl, id, h);
const invalidation = async (id: string) => {
  const s = (await trace(id)).stagingEvidence;
  return s?.kind === 'production' ? s.invalidation : null;
};
const recordBuild = async (revision: string, digest: string) =>
  Build.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/builds`,
          {
            repositoryId: ids.repo,
            revision,
            source: 'api',
            externalId: `pipeline-${randomUUID()}`,
            status: 'succeeded',
            startedAt: new Date(Date.now() - 60_000).toISOString(),
            finishedAt: new Date().toISOString(),
            artifacts: [{ name: 'orders', digest, kind: 'container' }],
          },
          h,
        )
        .expect(201)
    ).body,
  );
const askApproval = async (deploymentId: string) => {
  const r = await carol.post(
    `/v1/companies/${p.company}/approval-requests`,
    { action: 'deployment.promote', target: { deploymentId }, reason: 'Release' },
    h,
  );
  if (r.status !== 201) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
  const req = ApprovalRequest.parse(r.body);
  await alice
    .post(
      `/v1/approval-requests/${req.id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(req.version),
    )
    .expect(200);
};
const promote = async (id: string) => {
  const r = await carol.post(
    `/v1/deployments/${id}/promote`,
    {},
    ifm((await getDeployment(id)).version),
  );
  expect(r.status).toBe(200);
};
const goLive = async (id: string) => {
  const d = await getDeployment(id);
  github.statuses.set(Number(d.externalId), [
    { id: 1, state: 'success', description: 'Rolled out', created_at: new Date().toISOString() },
  ]);
  const live = Deployment.parse(
    (await alice.post(`/v1/deployments/${id}/refresh`, {}, h).expect(200)).body,
  );
  expect(live.status).toBe('succeeded');
};
const deploy = async (environment: string, revision: string, artifactDigest: string) => {
  const d = Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment, revision, artifactDigest },
          h,
        )
        .expect(201)
    ).body,
  );
  if (environment === 'production') await askApproval(d.id);
  await promote(d.id);
  await goLive(d.id);
  return d.id;
};
const check = (id: string, body: Record<string, unknown>, as: ApiClient = dave) =>
  as
    .at(native.publicUrl)
    .post(
      `/v1/deployments/${id}/checks`,
      { checked: 'Checkout 5xx rate under 0.1% for 30 minutes', observedAt: soon(), ...body },
      h,
    );
const latestCheck = async (id: string) =>
  DeploymentVerification.parse(
    (await alice.get(`/v1/deployments/${id}/verification`, h).expect(200)).body,
  ).summary.checkId!;
const step = async (id: string, action: string, as: ApiClient, body: unknown = {}) => {
  const cur = ChangeRecord.parse((await alice.get(`/v1/change-records/${id}`, h).expect(200)).body);
  return ChangeRecord.parse(
    (await as.post(`/v1/change-records/${id}/${action}`, body, ifm(cur.version)).expect(200)).body,
  );
};
/** A staging signal with a verified change record, both linked to `deploymentId`. */
const linkedChange = async (deploymentId: string) => {
  const s = SignalIntake.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/signals`,
          {
            kind: 'incident',
            severity: 'high',
            title: 'Checkout 5xx spike',
            applicationId: p.commerceApp,
            environment: 'staging',
          },
          h,
        )
        .expect(201)
    ).body,
  ).signal;
  await dave
    .post(`/v1/deployments/${deploymentId}/verification-links`, { signalId: s.id }, h)
    .expect(201);
  const c0 = ChangeRecord.parse(
    (
      await dave
        .post(
          `/v1/tasks/${s.taskId!}/change-records`,
          {
            summary: 'Raise the checkout connection pool to 50',
            rollbackPlan: 'Revert the pool size to 20 and redeploy',
            risk: 'low',
            verificationPlan: 'Checkout 5xx rate below 0.1% for 30 minutes',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await step(c0.id, 'approve', alice);
  await step(c0.id, 'implement', dave);
  const c = await step(c0.id, 'verify', dave, { summary: '5xx rate 0.02% over 30 minutes' });
  const v = DeploymentVerification.parse(
    (
      await dave
        .post(`/v1/deployments/${deploymentId}/verification-links`, { changeRecordId: c.id }, h)
        .expect(201)
    ).body,
  );
  const l = v.links.find((x) => x.target.type === 'change_record' && x.target.id === c.id)!;
  if (l.target.type !== 'change_record') throw new Error('unreachable');
  return { linkId: l.id, evidenceId: l.target.evidenceIds[0]! };
};
const setOnCall = async (userId: string | null) => {
  const list = ServiceOwnershipList.parse(
    (await alice.get(`/v1/companies/${p.company}/service-ownership`, h).expect(200)).body,
  );
  const app = list.items.find((o) => o.applicationId === p.commerceApp)!;
  await alice
    .put(`/v1/applications/${p.commerceApp}/on-call`, { onCallUserId: userId }, ifm(app.version))
    .expect(200);
};
const items = async (who: ApiClient, t = p.tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=staging_invalidated&limit=100`)
        .expect(200)
    ).body,
  ).items;

let transport: Awaited<ReturnType<typeof githubTransport>> | undefined;

beforeAll(async () => {
  github.server = createServer((req, res) => {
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
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'staging-invalidation');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const bobTenant = await createTenant(bob, 'staging-invalidation-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  ids.bobTenant = bobTenant;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  ids.ghVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.ghVar] = 'test-only-token';
  await api.restart();
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: `env:${ids.ghVar}` },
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

  // Builds A and B of R1; staging A verified on a check citing linked evidence; production
  // promoted from staging A, live, with dave on call.
  await recordBuild(R1, dg('a'));
  await recordBuild(R1, dg('b'));
  await recordBuild(R0, dg('0'));
  ids.stagingA = await deploy('staging', R1, dg('a'));
  const ln = await linkedChange(ids.stagingA);
  ids.linkA = ln.linkId;
  await check(ids.stagingA, { outcome: 'verified', evidenceIds: [ln.evidenceId] }).expect(201);
  ids.checkA = await latestCheck(ids.stagingA);
  const prod = Deployment.parse(
    (
      await alice
        .post(`/v1/deployments/${ids.stagingA}/promote-verified-staging`, {}, h)
        .expect(201)
    ).body,
  );
  ids.prod = prod.id;
  await askApproval(prod.id);
  await promote(prod.id);
  await goLive(prod.id);
  await setOnCall(ids.dave);
}, 180_000);

afterAll(async () => {
  await transport?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  github.server?.close();
  if (ids.ghVar) Reflect.deleteProperty(process.env, ids.ghVar);
});

describe('a live release whose staging evidence was invalidated (ADR-0089)', () => {
  it('shows nothing while the evidence holds, nor for an unrelated staging change', async () => {
    expect(await invalidation(ids.prod!)).toBeNull();
    expect(await items(dave)).toEqual([]);
    // A prior production check, recorded while the evidence holds.
    await check(ids.prod!, { outcome: 'verified' }).expect(201);
    ids.priorProdCheck = await latestCheck(ids.prod!);
    // Staging B (another artifact) fails its check: not this release's evidence.
    ids.stagingB = await deploy('staging', R1, dg('b'));
    await check(ids.stagingB, { outcome: 'failed' }).expect(201);
    expect(await items(dave)).toEqual([]);
    expect(await items(alice)).toEqual([]);
  });

  it('a withdrawn link: one item for the on-call person, naming release, check and reason', async () => {
    const before = await getDeployment(ids.prod!);
    await dave
      .post(
        `/v1/deployments/${ids.stagingA}/verification-links/${ids.linkA}/withdraw`,
        { reason: 'The change record belongs to another release.' },
        h,
      )
      .expect(201);
    const inv = await invalidation(ids.prod!);
    expect(inv).toMatchObject({
      key: `${ids.stagingA}:withdrawal:${ids.linkA}`,
      cause: 'link_withdrawn',
      addressedByCheckId: null,
      decidingCheckId: null,
    });
    expect(inv!.reason).toMatch(/withdrawn: The change record belongs to another release\./);
    ids.key1 = inv!.key;
    // Repeated reads do not duplicate it; it goes to the on-call person only.
    const [first, again] = [await items(dave), await items(dave)];
    expect(first).toHaveLength(1);
    expect(again).toEqual(first);
    expect(first[0]).toMatchObject({
      kind: 'staging_invalidated',
      record: {
        type: 'deployment',
        id: ids.prod,
        title: `Commerce API · ${R1.slice(0, 12)} in production`,
      },
      actor: { type: 'you' },
      link: { resource: 'deployment', id: ids.prod, anchor: 'verification' },
      evidenceLink: { resource: 'deployment', id: ids.stagingA, anchor: 'verification' },
    });
    expect(first[0]!.detail).toMatch(/Checkout 5xx rate under 0\.1% for 30 minutes/);
    expect(first[0]!.detail).toMatch(/belongs to another release/);
    expect(first[0]!.detail).toMatch(/You are on call/);
    expect(await items(alice)).toEqual([]);
    expect(await items(carol)).toEqual([]);
    // The full queue carries it beside nothing else for this deployment.
    const all = WorkQueuePage.parse(
      (
        await dave
          .at(native.publicUrl)
          .get(`/v1/tenants/${p.tenant}/work-queue?limit=100`)
          .expect(200)
      ).body,
    ).items.filter((i) => i.kind === 'staging_invalidated');
    expect(all).toHaveLength(1);
    // Neither the item nor reading it changes the deployment.
    const after = await getDeployment(ids.prod!);
    expect(after).toMatchObject({ status: 'succeeded', version: before.version });
    // The promotion evidence stays as recorded; the prior production check is separate.
    const t = await trace(ids.prod!);
    expect(t.stagingEvidence).toMatchObject({
      stagingDeploymentId: ids.stagingA,
      checkId: ids.checkA,
      holds: false,
    });
    expect(t.verification.checks.map((c) => c.id)).toContain(ids.priorProdCheck);
  });

  it('falls back to admins and owners without an eligible on-call person', async () => {
    await setOnCall(null);
    try {
      expect(await items(dave)).toEqual([]);
      for (const who of [alice, carol]) {
        const it = await items(who);
        expect(it).toHaveLength(1);
        expect(it[0]).toMatchObject({ actor: { type: 'role', role: 'admin' } });
        expect(it[0]!.detail).toMatch(/No on-call person is set/);
      }
    } finally {
      await setOnCall(ids.dave!);
    }
  });

  it('only a check naming the current invalidation addresses it', async () => {
    // A key that is not the current invalidation (invented, or of another staging deployment).
    for (const key of [
      `${ids.stagingA}:check:${randomUUID()}`,
      `${ids.stagingB}:withdrawal:${ids.linkA}`,
    ]) {
      const r = await check(ids.prod!, { outcome: 'verified', addressesStagingInvalidation: key });
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('conflict');
    }
    // Malformed, or on a deployment without an invalidation.
    await check(ids.prod!, { outcome: 'verified', addressesStagingInvalidation: 'x' }).expect(400);
    const r = await check(ids.stagingB!, {
      outcome: 'verified',
      addressesStagingInvalidation: ids.key1,
    });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation_failed');
    // The database refuses an acknowledgement of another staging deployment's evidence too.
    await expect(
      db.su.query(
        `INSERT INTO deployment_verifications (tenant_id, company_id, deployment_id, checked, observed_at, outcome, recorded_by, addresses_staging_invalidation)
         SELECT tenant_id, company_id, id, 'x', now(), 'verified', $2, $3 FROM deployments WHERE id = $1`,
        [ids.prod, ids.dave, `${ids.stagingB}:withdrawal:${ids.linkA}`],
      ),
    ).rejects.toThrow(/addresses only an invalidation of the staging evidence/);
    // The prior production check did not acknowledge it: still one item.
    expect(await items(dave)).toHaveLength(1);
  });

  it('a check addressing it closes the item; a later invalidation is a new item', async () => {
    await check(ids.prod!, {
      outcome: 'verified',
      checked: 'Production checkout healthy after the staging link was withdrawn',
      addressesStagingInvalidation: ids.key1,
    }).expect(201);
    const ack = await latestCheck(ids.prod!);
    expect(await items(dave)).toEqual([]);
    expect(await invalidation(ids.prod!)).toMatchObject({ key: ids.key1, addressedByCheckId: ack });
    expect((await getDeployment(ids.prod!)).status).toBe('succeeded');
    const t = await trace(ids.prod!);
    expect(t.verification.checks.find((c) => c.id === ack)).toMatchObject({
      addressesStagingInvalidation: ids.key1,
    });
    // A correction of the staging check supersedes it: a new invalidation, a new item.
    await check(ids.stagingA!, { outcome: 'failed', correctsId: ids.checkA }).expect(201);
    const correction = await latestCheck(ids.stagingA!);
    const inv = await invalidation(ids.prod!);
    expect(inv).toMatchObject({
      key: `${ids.stagingA}:check:${correction}`,
      cause: 'check_superseded',
      decidingCheckId: correction,
      addressedByCheckId: null,
    });
    expect(inv!.reason).toMatch(/was corrected; the correction is failed/);
    const next = await items(dave);
    expect(next).toHaveLength(1);
    expect(next[0]!.detail).toMatch(/was corrected/);
    // The earlier acknowledgement cannot be reused for it.
    const stale = await check(ids.prod!, {
      outcome: 'verified',
      addressesStagingInvalidation: ids.key1,
    });
    expect(stale.status).toBe(409);
    expect(await items(dave)).toHaveLength(1);
  });

  it('closes when the release is superseded; the old production deployment produces no item', async () => {
    ids.prodNext = await deploy('production', R0, dg('0'));
    expect(await items(dave)).toEqual([]);
    expect(await items(alice)).toEqual([]);
    // The old release's trace still explains its evidence no longer holds.
    expect((await invalidation(ids.prod!))?.cause).toBe('check_superseded');
    expect((await getDeployment(ids.prod!)).status).toBe('succeeded');
  });

  it('another tenant sees none of it', async () => {
    expect(await items(bob, ids.bobTenant)).toEqual([]);
    await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${p.tenant}/work-queue?kind=staging_invalidated`)
      .expect(404);
    await bob.at(native.publicUrl).get(`/v1/deployments/${ids.prod}/trace`, bh).expect(404);
    // An unknown kind is refused.
    await dave
      .at(native.publicUrl)
      .get(`/v1/tenants/${p.tenant}/work-queue?kind=staging`)
      .expect(400);
  });
});
