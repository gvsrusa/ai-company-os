import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ApprovalRequest,
  ChangeRecord,
  Deployment,
  DeploymentVerification,
  InvitationCreated,
  PushPayload,
  PushSubscription,
  ServiceOwnershipList,
  SignalIntake,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * Production verification follow-up in the work queue (ADR-0072): a live production deployment
 * whose active remediation link awaits a first post-release check, or whose deciding check relied
 * on a withdrawn link, is a `verification_due` item for the application's on-call person (while
 * they are an active member who may record checks), otherwise for admins and owners. Browser push
 * is planned by the outbox relay, deduplicated per deployment and verification episode, and
 * re-checked by the API's push sender. Real PostgreSQL with RLS and Keycloak tokens; deployments,
 * links, checks and withdrawals go through the public API. Only the push service is a stand-in.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member, on call for the commerce application
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const sha = (c: string) => c.repeat(40);
const dg = (c: string) => `sha256:${c.repeat(64)}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const soon = () => new Date(Date.now() + 1000).toISOString();

// ---------------------------------------------------------------- the push service stand-in
const push = {
  server: null as Server | null,
  base: '',
  seen: [] as { path: string; body: Buffer }[],
};
function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    /** RFC 8291 decryption, as the browser does it. */
    decrypt(body: Buffer): unknown {
      const salt = body.subarray(0, 16);
      const idlen = body[20]!;
      const asPublic = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
      const expand = (prk: Buffer, info: string | Buffer, n: number) =>
        hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n);
      const ikm = expand(
        hmac(auth, ecdh.computeSecret(asPublic)),
        Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]),
        32,
      );
      const prk = hmac(salt, ikm);
      const d = createDecipheriv(
        'aes-128-gcm',
        expand(prk, 'Content-Encoding: aes128gcm\0', 16),
        expand(prk, 'Content-Encoding: nonce\0', 12),
      );
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
    },
  };
}
const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function subscribe(who: ApiClient, b: ReturnType<typeof browser>, path: string) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      {
        endpoint: `https://push.example.test/${path}`,
        keys: b.keys,
        kinds: ['verification_due'],
      },
      h,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${path}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
const deliveries = async (subscriptionId: string) =>
  (
    await db.su.query<{
      status: string;
      reason: string | null;
      kind: string;
      record_type: string;
      record_id: string;
      episode: string;
    }>(
      `SELECT status, reason, kind, record_type, record_id, episode FROM push_deliveries
        WHERE subscription_id = $1 ORDER BY created_at`,
      [subscriptionId],
    )
  ).rows;

// ---------------------------------------------------------------- the release flow
const deployment = async (id: string) =>
  Deployment.parse((await alice.get(`/v1/deployments/${id}`, h).expect(200)).body);
const recordBuild = (revision: string, digest: string) =>
  alice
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
    .expect(201);
const requestDeployment = async (environment: string, revision: string, digest: string) =>
  Deployment.parse(
    (
      await alice
        .post(
          `/v1/applications/${p.commerceApp}/deployments`,
          { environment, revision, artifactDigest: digest },
          h,
        )
        .expect(201)
    ).body,
  );
const reportSucceeded = async (id: string) => {
  const cur = await deployment(id);
  await alice
    .post(`/v1/deployments/${id}/report`, { outcome: 'succeeded' }, ifm(cur.version))
    .expect(200);
};
/** Staging: promote and report. */
const deployStaging = async (revision: string, digest: string) => {
  const d = await requestDeployment('staging', revision, digest);
  await alice.post(`/v1/deployments/${d.id}/promote`, {}, ifm(d.version)).expect(200);
  await reportSucceeded(d.id);
  return d.id;
};
/** Production: carol asks for deployment.promote, alice approves, carol promotes, alice reports. */
const deployProduction = async (revision: string, digest: string) => {
  const d = await requestDeployment('production', revision, digest);
  const req = ApprovalRequest.parse(
    (
      await carol
        .post(
          `/v1/companies/${p.company}/approval-requests`,
          { action: 'deployment.promote', target: { deploymentId: d.id }, reason: 'Fix release' },
          h,
        )
        .expect(201)
    ).body,
  );
  await alice
    .post(
      `/v1/approval-requests/${req.id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(req.version),
    )
    .expect(200);
  const cur = await deployment(d.id);
  await carol.post(`/v1/deployments/${d.id}/promote`, {}, ifm(cur.version)).expect(200);
  await reportSucceeded(d.id);
  return d.id;
};
const report = async (body: Record<string, unknown>) =>
  SignalIntake.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/signals`,
          { kind: 'incident', severity: 'high', title: 'Checkout 5xx spike', ...body },
          h,
        )
        .expect(201)
    ).body,
  ).signal;
const step = async (id: string, action: string, as: ApiClient, body: unknown = {}) => {
  const cur = ChangeRecord.parse((await alice.get(`/v1/change-records/${id}`, h).expect(200)).body);
  return ChangeRecord.parse(
    (await as.post(`/v1/change-records/${id}/${action}`, body, ifm(cur.version)).expect(200)).body,
  );
};
const verifiedChange = async (taskId: string) => {
  const c = ChangeRecord.parse(
    (
      await dave
        .post(
          `/v1/tasks/${taskId}/change-records`,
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
  await step(c.id, 'approve', alice);
  await step(c.id, 'implement', dave);
  return step(c.id, 'verify', dave, { summary: '5xx rate 0.02% over 30 minutes' });
};
const link = (id: string, body: Record<string, unknown>) =>
  dave.post(`/v1/deployments/${id}/verification-links`, body, h).expect(201);
const check = async (id: string, body: Record<string, unknown> = {}) =>
  DeploymentVerification.parse(
    (
      await dave
        .post(
          `/v1/deployments/${id}/checks`,
          {
            checked: 'Checkout 5xx rate under 0.1% for 30 minutes',
            observedAt: soon(),
            outcome: 'verified',
            evidenceUrls: ['https://grafana.example.test/d/checkout'],
            ...body,
          },
          h,
        )
        .expect(201)
    ).body,
  );
const withdraw = (id: string, linkId: string) =>
  dave
    .post(
      `/v1/deployments/${id}/verification-links/${linkId}/withdraw`,
      { reason: 'The fix shipped in the next release.' },
      h,
    )
    .expect(201);
const setOnCall = async (userId: string | null) => {
  const list = ServiceOwnershipList.parse(
    (await alice.get(`/v1/companies/${p.company}/service-ownership`, h).expect(200)).body,
  );
  const app = list.items.find((o) => o.applicationId === p.commerceApp)!;
  await alice
    .put(`/v1/applications/${p.commerceApp}/on-call`, { onCallUserId: userId }, ifm(app.version))
    .expect(200);
};
const setState = (userId: string, state: 'active' | 'suspended') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    userId,
    p.tenant,
    state,
  ]);
const due = async (who: ApiClient, t = p.tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=verification_due&limit=100`)
        .expect(200)
    ).body,
  ).items;
const dueFor = async (who: ApiClient, deploymentId: string) =>
  (await due(who)).filter((i) => i.record.id === deploymentId);

beforeAll(async () => {
  push.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      push.seen.push({ path: req.url!, body: Buffer.concat(chunks) });
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise<void>((r) => push.server!.listen(0, '127.0.0.1', r));
  push.base = `http://127.0.0.1:${(push.server.address() as AddressInfo).port}`;
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    env: {
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:ops@example.test',
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
    },
  });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'due-tenant');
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
  const bobTenant = await createTenant(bob, 'due-other');
  await seedPortfolio(bob, bobTenant, 'other');
  bh = { 'X-Tenant-Id': bobTenant };
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id;
  ids.repo = (
    await db.su.query<{ id: string }>(
      `INSERT INTO repositories (tenant_id, company_id, application_id, provider, owner_name, repo_name, source_system, source_uri, created_by)
       VALUES ($1,$2,$3,'local_git','acme','orders','local_git','file:///srv/git/acme/orders',$4) RETURNING id`,
      [p.tenant, p.company, p.commerceApp, ids.alice],
    )
  ).rows[0]!.id;
  for (const c of ['a', 'b', 'c', 'd', 'e']) await recordBuild(sha(c), dg(c));
  await setOnCall(ids.dave!);
  await drain(); // setup events plan nothing (no subscriptions yet)
});

afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

beforeEach(() => {
  push.seen.length = 0;
});

describe('verification follow-up (ADR-0072)', () => {
  const daveBrowser = browser();
  const aliceBrowser = browser();

  it('is nothing for staging, or for a production deployment with only a nearby unlinked signal', async () => {
    ids.daveSub = await subscribe(dave, daveBrowser, 'dave');
    ids.aliceSub = await subscribe(alice, aliceBrowser, 'alice');
    // Wrong environment: a staging deployment with an active link and no check.
    ids.staging = await deployStaging(sha('d'), dg('d'));
    const st = await report({ applicationId: p.commerceApp, environment: 'staging' });
    await link(ids.staging, { signalId: st.id });
    // A live production deployment with a production signal of the same application nearby,
    // never linked: context only, not a follow-up.
    ids.d1 = await deployProduction(sha('a'), dg('a'));
    const nearby = await report({ applicationId: p.commerceApp, environment: 'production' });
    const v = DeploymentVerification.parse(
      (await alice.get(`/v1/deployments/${ids.d1}/verification`, h).expect(200)).body,
    );
    expect(v.nearbySignals.items.map((s) => s.id)).toContain(nearby.id);
    for (const who of [alice, carol, dave]) expect(await due(who)).toEqual([]);
    await drain();
    await sender().runOnce();
    expect(await deliveries(ids.daveSub)).toEqual([]);
    expect(push.seen).toEqual([]);
  });

  it('appears for the on-call person once a remediation link awaits the first check, and is pushed once', async () => {
    const s = await report({ applicationId: p.commerceApp, environment: 'production' });
    await link(ids.d1!, { signalId: s.id });
    const c = await verifiedChange(s.taskId!);
    const v = DeploymentVerification.parse((await link(ids.d1!, { changeRecordId: c.id })).body);
    const l = v.links.find((x) => x.target.type === 'change_record')!;
    if (l.target.type !== 'change_record') throw new Error('unreachable');
    ids.changeLink = l.id;
    ids.evidence = l.target.evidenceIds[0]!;

    const [item, ...rest] = await dueFor(dave, ids.d1!);
    expect(rest).toEqual([]);
    expect(item).toMatchObject({
      kind: 'verification_due',
      approvalKind: null,
      record: {
        type: 'deployment',
        id: ids.d1,
        title: `Commerce API · ${sha('a').slice(0, 12)} in production`,
      },
      actor: { type: 'you' },
      project: { id: p.commerceProject },
      link: { resource: 'deployment', id: ids.d1, tab: null, anchor: 'verification' },
    });
    expect(item!.detail).toMatch(/no post-release check yet/);
    expect(item!.detail).toMatch(/You are on call/);
    // Routed to the eligible on-call person only: not to the owner or an admin.
    expect(await dueFor(alice, ids.d1!)).toEqual([]);
    expect(await dueFor(carol, ids.d1!)).toEqual([]);

    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1, skipped: 1 });
    const dd = await deliveries(ids.daveSub);
    expect(dd).toEqual([
      {
        status: 'sent',
        reason: null,
        kind: 'verification_due',
        record_type: 'deployment',
        record_id: ids.d1,
        episode: `verification:${ids.d1}:unchecked`,
      },
    ]);
    expect((await deliveries(ids.aliceSub)).map((d) => d.reason)).toEqual([
      'not actionable by the subscriber',
    ]);
    const msg = PushPayload.parse(daveBrowser.decrypt(push.seen[0]!.body));
    expect(msg).toEqual({
      title: 'AI Company OS',
      body: 'A production release needs a post-release check in Acme.',
      // The queue link with its anchor (ADR-0096): the click lands on the check form.
      url: `/t/${p.tenant}/d/${ids.d1}#verification-h`,
      tag: `verification_due:${ids.d1}`,
    });
    // The same episode again (a replayed event, another link) is never planned twice.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1, 'DeploymentVerificationLinked', 'deployment', $2, 1, '{}')`,
      [p.tenant, ids.d1],
    );
    await drain();
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(await deliveries(ids.daveSub)).toHaveLength(1);
  });

  it('disappears once a check is recorded', async () => {
    const v = await check(ids.d1!, { evidenceIds: [ids.evidence], evidenceUrls: [] });
    ids.check1 = v.checks[0]!.id;
    expect(v.summary.status).toBe('verified');
    expect(await dueFor(dave, ids.d1!)).toEqual([]);
    expect(await dueFor(alice, ids.d1!)).toEqual([]);
  });

  it('reappears when a withdrawal invalidates the deciding check, then clears after correction', async () => {
    await withdraw(ids.d1!, ids.changeLink!);
    const [item] = await dueFor(dave, ids.d1!);
    expect(item!.detail).toMatch(/relied on a withdrawn link/);
    expect(item!.detail).toMatch(/Record a correction/);
    await drain();
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    expect((await deliveries(ids.daveSub)).at(-1)).toMatchObject({
      status: 'sent',
      episode: `verification:${ids.d1}:check:${ids.check1}`,
    });
    // The correction is a new check naming the flagged one; the deployment is decided again.
    const v = await check(ids.d1!, { correctsId: ids.check1 });
    expect(v.summary.status).toBe('verified');
    expect(await dueFor(dave, ids.d1!)).toEqual([]);
  });

  it('re-checks a planned delivery at send time: a check recorded meanwhile skips it', async () => {
    // A due item for the next live deployment, planned but not yet sent when a check lands.
    ids.d2 = await deployProduction(sha('b'), dg('b'));
    const s = await report({ applicationId: p.commerceApp, environment: 'production' });
    await link(ids.d2, { signalId: s.id });
    await drain();
    await check(ids.d2);
    expect(await sender().runOnce()).toMatchObject({ sent: 0 });
    expect((await deliveries(ids.daveSub)).at(-1)).toMatchObject({
      status: 'skipped',
      record_id: ids.d2,
    });
  });

  it('falls back to admins and owners when the on-call person is suspended', async () => {
    ids.d3 = await deployProduction(sha('c'), dg('c'));
    const s = await report({ applicationId: p.commerceApp, environment: 'production' });
    await link(ids.d3, { signalId: s.id });
    expect((await dueFor(dave, ids.d3)).map((i) => i.actor)).toEqual([{ type: 'you' }]);
    await setState(ids.dave!, 'suspended');
    try {
      await dave
        .at(native.publicUrl)
        .get(`/v1/tenants/${p.tenant}/work-queue?kind=verification_due`)
        .expect(404);
      for (const who of [alice, carol]) {
        const [item] = await dueFor(who, ids.d3);
        expect(item).toMatchObject({ actor: { type: 'role', role: 'admin' } });
        expect(item!.detail).toMatch(/on-call person can no longer record checks/);
      }
      // Push follows the queue: the owner's browser now gets it, the suspended member's not.
      await drain();
      await sender().runOnce();
      expect((await deliveries(ids.aliceSub)).at(-1)).toMatchObject({
        status: 'sent',
        record_id: ids.d3,
      });
      expect((await deliveries(ids.daveSub)).at(-1)).toMatchObject({
        status: 'skipped',
        record_id: ids.d3,
        reason: 'not an active member',
      });
    } finally {
      await setState(ids.dave!, 'active');
    }
    // A member who is not on call never gets it: with nobody on call it is the admins'.
    await setOnCall(null);
    expect(await dueFor(dave, ids.d3)).toEqual([]);
    const [item] = await dueFor(carol, ids.d3);
    expect(item!.detail).toMatch(/No on-call person is set/);
    await setOnCall(ids.dave!);
  });

  it('is gone once a later production deployment supersedes the live one', async () => {
    expect(await dueFor(dave, ids.d3!)).toHaveLength(1);
    ids.d4 = await deployProduction(sha('e'), dg('e'));
    for (const who of [alice, carol, dave]) expect(await due(who)).toEqual([]);
  });

  it("is 404 for another tenant's member and never shows another tenant's deployments", async () => {
    await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${p.tenant}/work-queue?kind=verification_due`)
      .expect(404);
    await bob.get(`/v1/deployments/${ids.d4}/verification`, bh).expect(404);
    const other = await due(bob, bh['X-Tenant-Id']!);
    expect(other).toEqual([]);
    // A strict contract: a kind outside the queue's is refused.
    await dave
      .at(native.publicUrl)
      .get(`/v1/tenants/${p.tenant}/work-queue?kind=verification`)
      .expect(400);
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, p.tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for verification_due items', () => {
    expect(parity.verification_due ?? 0).toBeGreaterThan(0);
  });
});
