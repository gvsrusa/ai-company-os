import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ApprovalRequest,
  Build,
  ChangeRecord,
  Deployment,
  DeploymentVerification,
  InvitationCreated,
  PushPayload,
  PushSubscription,
  queueLinkPath,
  ServiceOwnershipList,
  SignalIntake,
  WorkQueuePage,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * Browser push for `staging_invalidated` (ADR-0096): one planned delivery per opted-in
 * subscription per invalidation, re-checked at send time against the live queue (the item, its
 * routing and the current invalidation key), and opening exactly the queue's link. The staging
 * fixture is the one of staging-invalidation-queue.api.test.ts (GitHub is a local stand-in); the
 * push service is a local stand-in that decrypts with the browser's keys. Everything else is
 * real: PostgreSQL with RLS, Keycloak tokens, the outbox relay and the API's push sender.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member, on call
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let relayDb: Kysely<DB>;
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
  as.post(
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

// ---------------------------------------------------------------- push
const push = {
  server: null as Server | null,
  base: '',
  seen: [] as { path: string; body: Buffer }[],
};
/** A browser: its own P-256 key pair and auth secret, and RFC 8291 decryption. */
function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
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
type Browser = ReturnType<typeof browser>;
const [dv, al, cb, cb2, bb] = [browser(), browser(), browser(), browser(), browser()];
const subs: Record<string, string> = {};
const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function subscribe(
  who: ApiClient,
  b: Browser,
  name: string,
  kinds: string[],
  headers = h,
): Promise<string> {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds },
      headers,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${name}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
/** Every delivery of a subscription, oldest first. */
const deliveries = async (sub: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; episode: string; kind: string }>(
      `SELECT status, reason, episode, kind FROM push_deliveries WHERE subscription_id = $1 AND kind = 'staging_invalidated' ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const last = async (sub: string) => (await deliveries(sub)).at(-1);
/** What one browser received, decrypted. */
const received = (name: string, b: Browser) =>
  push.seen.filter((s) => s.path === `/${name}`).map((s) => PushPayload.parse(b.decrypt(s.body)));
/** Re-delivers an outbox event to the relay, as a retry after a lost acknowledgement would. */
async function replay(eventType: string) {
  const ev = await db.su.query<{ id: string }>(
    `SELECT id FROM outbox_events WHERE tenant_id = $1 AND event_type = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
    [p.tenant, eventType],
  );
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload
       FROM outbox_events WHERE id = $1`,
    [ev.rows[0]!.id],
  );
  await drain();
}
const setMembership = (user: string, state: 'active' | 'suspended') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    p.tenant,
    user,
    state,
  ]);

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
  github.url = `http://127.0.0.1:${(github.server.address() as AddressInfo).port}`;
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
    github: (token) => new GitHubRepositoryService(token, fetch, github.url),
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
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id;
  ids.carol = (await carol.get('/v1/me').expect(200)).body.id;
  await drain(); // the setup's events (verification follow-ups, nobody subscribed yet)
  // Opted in: dave (on call), alice and carol (owner, admin: the fallback responders). Carol's
  // other browser is an existing subscription from before the opt-in existed; bob is another
  // tenant's owner who opted in there.
  subs.dave = await subscribe(dave, dv, 'dave', ['staging_invalidated']);
  subs.alice = await subscribe(alice, al, 'alice', ['staging_invalidated', 'verification_due']);
  subs.carol = await subscribe(carol, cb, 'carol', ['staging_invalidated']);
  subs.carolOld = await subscribe(carol, cb2, 'carol-old', [
    'approval',
    'task_review',
    'failed_run',
    'blocked_task',
    'verification_due',
  ]);
  subs.bob = await subscribe(bob, bb, 'bob', ['staging_invalidated'], bh);
}, 180_000);

afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  github.server?.close();
  push.server?.close();
  if (ids.ghVar) Reflect.deleteProperty(process.env, ids.ghVar);
});

beforeEach(() => {
  push.seen.length = 0;
});

const withdraw = () =>
  dave
    .post(
      `/v1/deployments/${ids.stagingA}/verification-links/${ids.linkA}/withdraw`,
      { reason: 'The change record belongs to another release.' },
      h,
    )
    .expect(201);
/** A newer staging observation: it decides instead of the bound check, a new invalidation. */
const newerStagingCheck = async () => {
  await check(ids.stagingA!, { outcome: 'verified' }).expect(201);
  return `staging:${ids.prod}:${ids.stagingA}:check:${await latestCheck(ids.stagingA!)}`;
};

describe('browser push for a live release whose staging evidence was invalidated (ADR-0096)', () => {
  it('nothing is planned while the evidence holds', async () => {
    for (const s of Object.values(subs)) expect(await deliveries(s)).toEqual([]);
  });

  it('one delivery per opted-in subscription; a replayed event plans nothing more', async () => {
    await withdraw();
    await drain();
    const key = `staging:${ids.prod}:${ids.stagingA}:withdrawal:${ids.linkA}`;
    for (const s of [subs.dave!, subs.alice!, subs.carol!])
      expect(await deliveries(s)).toEqual([
        { status: 'pending', reason: null, episode: key, kind: 'staging_invalidated' },
      ]);
    // An existing subscription did not gain the kind; another tenant is never planned for.
    expect(await deliveries(subs.carolOld!)).toEqual([]);
    expect(await deliveries(subs.bob!)).toEqual([]);
    await replay('DeploymentVerificationLinkWithdrawn');
    for (const s of [subs.dave!, subs.alice!, subs.carol!])
      expect(await deliveries(s)).toHaveLength(1);
  });

  it('sends only to the responder the queue routes it to, opening the queue’s exact link', async () => {
    // Carol has left (suspended) by the time the sender runs.
    await setMembership(ids.carol!, 'suspended');
    try {
      await sender().runOnce();
    } finally {
      await setMembership(ids.carol!, 'active');
    }
    expect(await last(subs.dave!)).toMatchObject({ status: 'sent' });
    expect(await last(subs.alice!)).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
    expect(await last(subs.carol!)).toMatchObject({
      status: 'skipped',
      reason: 'not an active member',
    });
    const [msg, ...more] = received('dave', dv);
    expect(more).toEqual([]);
    const [item] = await items(dave);
    expect(item).toBeDefined();
    // The same page, tab and anchor as the queue link (apps/web queueHref uses queueLinkPath).
    expect(msg!.url).toBe(queueLinkPath(p.tenant, item!.link, item!.record.id));
    expect(msg!.url).toBe(`/t/${p.tenant}/d/${ids.prod}#verification-h`);
    // Generic lock-screen text: the kind and the company, nothing about the release.
    expect(msg!.body).toBe('A live release’s staging evidence no longer holds in Acme.');
    expect(JSON.stringify(msg)).not.toMatch(/Checkout|withdrawn|another release|orders/i);
    expect(received('alice', al)).toEqual([]);
    expect(received('carol', cb)).toEqual([]);
  });

  it('addressed before sending: suppressed; a later distinct invalidation notifies again', async () => {
    const key = await newerStagingCheck();
    await drain();
    expect(await last(subs.dave!)).toMatchObject({ status: 'pending', episode: key });
    await check(ids.prod!, {
      outcome: 'verified',
      checked: 'Production healthy after the newer staging observation',
      addressesStagingInvalidation: key.slice(`staging:${ids.prod}:`.length),
    }).expect(201);
    await sender().runOnce();
    expect(await last(subs.dave!)).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
    expect(received('dave', dv)).toEqual([]);
    // Another invalidation: a new episode, planned and sent again.
    const next = await newerStagingCheck();
    await drain();
    expect(await last(subs.dave!)).toMatchObject({ status: 'pending', episode: next });
    await sender().runOnce();
    expect(await last(subs.dave!)).toMatchObject({ status: 'sent', episode: next });
    expect(received('dave', dv)).toHaveLength(1);
    expect((await deliveries(subs.dave!)).map((d) => d.episode)).toHaveLength(3);
  });

  it('the responder changes before sending: the new responder is notified, not the old', async () => {
    const key = await newerStagingCheck();
    await drain();
    await setOnCall(null);
    try {
      await sender().runOnce();
    } finally {
      await setOnCall(ids.dave!);
    }
    expect(await last(subs.dave!)).toMatchObject({
      episode: key,
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
    for (const s of [subs.alice!, subs.carol!])
      expect(await last(s)).toMatchObject({ episode: key, status: 'sent' });
    expect(received('dave', dv)).toEqual([]);
    expect(received('alice', al)).toHaveLength(1);
  });

  it('a delivery whose invalidation was replaced before sending is not sent; the newer one is', async () => {
    const older = await newerStagingCheck();
    await drain();
    const newer = await newerStagingCheck();
    await drain();
    await sender().runOnce();
    const ds = await deliveries(subs.dave!);
    expect(ds.find((d) => d.episode === older)).toMatchObject({
      status: 'skipped',
      reason: 'its episode is no longer current',
    });
    expect(ds.find((d) => d.episode === newer)).toMatchObject({ status: 'sent' });
    expect(received('dave', dv)).toHaveLength(1);
  });

  it('superseded before sending: suppressed', async () => {
    const key = await newerStagingCheck();
    await drain();
    expect(await last(subs.dave!)).toMatchObject({ status: 'pending', episode: key });
    await deploy('production', R0, dg('0'));
    await drain();
    await sender().runOnce();
    expect((await deliveries(subs.dave!)).find((d) => d.episode === key)).toMatchObject({
      status: 'skipped',
      reason: 'not actionable by the subscriber',
    });
    expect(received('dave', dv)).toEqual([]);
  });

  it('another tenant and an existing subscription received nothing throughout', async () => {
    expect(await deliveries(subs.bob!)).toEqual([]);
    expect(await deliveries(subs.carolOld!)).toEqual([]);
    expect(
      (
        await db.su.query(`SELECT count(*)::int AS n FROM push_deliveries WHERE tenant_id = $1`, [
          ids.bobTenant,
        ])
      ).rows,
    ).toEqual([{ n: 0 }]);
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, p.tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for staging_invalidated items', () => {
    expect(parity.staging_invalidated ?? 0).toBeGreaterThan(0);
  });
});
