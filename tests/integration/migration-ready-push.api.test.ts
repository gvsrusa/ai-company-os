import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  PushPayload,
  PushSubscription,
  queueLinkPath,
  TaskDetail,
  VersionDeprecation,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * Browser push for `migration_ready` (ADR-0096): a consumer migration whose task was accepted (or
 * cancelled where removal is possible) is planned once per opted-in subscription for that
 * readiness episode, re-checked at send time against the subscriber's live queue (catalog.write,
 * the migration still open) and opens the migration's row on the interface's lifecycle tab. The
 * fixture is the one of work-queue-migrations.api.test.ts; the push service is a local stand-in
 * that decrypts with the browser's keys. Real PostgreSQL with RLS, Keycloak, relay and sender.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient;
let carol: ApiClient;
let dave: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
let relayDb: Kysely<DB>;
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
const [dv, cb, al, bb] = [browser(), browser(), browser(), browser()];
const subs: Record<string, string> = {};
const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function subscribe(who: ApiClient, b: Browser, name: string, kinds: string[], headers = h) {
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
const deliveries = async (sub: string, recordId?: string) =>
  (
    await db.su.query<{
      status: string;
      reason: string | null;
      episode: string;
      record_type: string;
    }>(
      `SELECT status, reason, episode, record_type FROM push_deliveries
        WHERE subscription_id = $1 AND kind = 'migration_ready' AND ($2::uuid IS NULL OR record_id = $2)
        ORDER BY created_at, id`,
      [sub, recordId ?? null],
    )
  ).rows;
const received = (name: string, b: Browser) =>
  push.seen.filter((s) => s.path === `/${name}`).map((s) => PushPayload.parse(b.decrypt(s.body)));
const setMembership = (user: string, col: 'state' | 'role', value: string) =>
  db.su.query(`UPDATE memberships SET ${col} = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    user,
    value,
  ]);

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const ok = async <T>(r: Promise<{ status: number; body: T }>, status: number) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const queue = async (who: ApiClient, kind = 'migration_ready', t = tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=${kind}&limit=100`)
        .expect(200)
    ).body,
  ).items;
const deprecation = async () =>
  VersionDeprecation.parse(
    (await alice.get(`/v1/interface-versions/${p.ordersV1}/migrations`, h).expect(200)).body,
  );
const migrationOf = async (app: string) =>
  (await deprecation()).migrations.find((m) => m.consumerApplicationId === app)!;
const itemFor = async (who: ApiClient, migrationId: string) =>
  (await queue(who)).filter((i) => i.record.id === migrationId);
const toReview = async (taskId: string) => {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [taskId, s]);
};
const accept = async (taskId: string) => {
  await toReview(taskId);
  const d = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
  await (d.task.createdBy === ids.alice ? dave : alice)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'migration reviewed' },
      ifm(d.task.version),
    )
    .expect(200);
};
const cancel = async (taskId: string) => {
  const d = TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);
  await alice
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'cancelled', reason: 'the client is being removed instead' },
      ifm(d.task.version),
    )
    .expect(200);
};
const pin = (app: string, versionId: string, environment = 'staging') =>
  ok(
    alice.post(
      `/v1/applications/${app}/dependencies`,
      { interfaceVersionId: versionId, environment },
      h,
    ),
    201,
  );

const contract = ordersV1() as { paths: Record<string, unknown> };
async function version(semver: string) {
  contract.paths[`/v${semver.replace(/\./g, '_')}`] = {
    get: { responses: { '200': { description: 'ok' } } },
  };
  return (
    await ok(
      alice.post(
        `/v1/interfaces/${p.ordersInterface}/versions`,
        {
          semanticVersion: semver,
          environments: ['staging', 'production'],
          requiredScopes: [],
          contract,
        },
        h,
      ),
      201,
    )
  ).id as string;
}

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
  tenant = await createTenant(alice, 'migration-queue-tenant');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  const product = (
    await ok(
      alice.post(`/v1/companies/${p.company}/products`, { slug: 'finance', name: 'Finance' }, h),
      201,
    )
  ).id;
  for (const slug of ['billing', 'reports', 'ledger', 'audit']) {
    const project = (
      await ok(alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h), 201)
    ).id;
    ids[`${slug}Project`] = project;
    ids[slug] = (
      await ok(
        alice.post(
          `/v1/companies/${p.company}/applications`,
          { slug, name: `${slug} service`, productId: product, owningProjectId: project },
          h,
        ),
        201,
      )
    ).id;
  }
  ids.analytics = p.analyticsApp;
  for (const app of [ids.analytics!, ids.billing!, ids.ledger!, ids.audit!])
    await pin(app, p.ordersV1);
  // 1.0.0 was published for staging only; a production consumer of it from before that rule.
  await db.su.query(
    `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id,
       provider_application_id, interface_version_id, environment, provenance, evidence_id,
       created_by)
     SELECT tenant_id, company_id, $1, provider_application_id, interface_version_id,
       'production', 'declared', evidence_id, created_by
       FROM dependency_edges WHERE consumer_application_id = $2 AND interface_version_id = $3`,
    [ids.reports, ids.analytics, p.ordersV1],
  );
  ids.v15 = await version('1.5.0');
  ids.v2 = await version('2.0.0');
  const v = await deprecation();
  await alice
    .post(
      `/v1/interface-versions/${p.ordersV1}/deprecate`,
      {
        sunsetDate: new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10),
        replacementVersionId: ids.v2,
        reason: '2.0 supersedes',
      },
      ifm(v.lifecycleVersion),
    )
    .expect(200);
  bobTenant = await createTenant(bob, 'migration-queue-other');
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  await drain(); // the setup's events
  // dave (member, catalog.write) and carol (auditor) opted in; alice's browser is an existing
  // subscription without the new kind; bob opted in for his own tenant.
  subs.dave = await subscribe(dave, dv, 'dave', ['migration_ready']);
  subs.carol = await subscribe(carol, cb, 'carol', ['migration_ready', 'task_review']);
  subs.alice = await subscribe(alice, al, 'alice', ['task_review', 'approval', 'verification_due']);
  subs.bob = await subscribe(bob, bb, 'bob', ['migration_ready'], { 'X-Tenant-Id': bobTenant });
}, 120_000);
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

describe('browser push for a consumer migration ready to close (ADR-0096)', () => {
  it('nothing while the migration tasks are open', async () => {
    await drain();
    for (const s of Object.values(subs)) expect(await deliveries(s)).toEqual([]);
  });

  it('accepting the task plans one delivery per opted-in subscription; a replay plans no more', async () => {
    const m = await migrationOf(ids.analytics!);
    ids.mAnalytics = m.id;
    await accept(m.migrationTaskId);
    await drain();
    const [t] = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
        [m.migrationTaskId],
      )
    ).rows;
    const episode = `migration:${m.id}:${t!.id}`;
    for (const s of [subs.dave!, subs.carol!])
      expect(await deliveries(s, m.id)).toEqual([
        { status: 'pending', reason: null, episode, record_type: 'consumer_migration' },
      ]);
    expect(await deliveries(subs.alice!)).toEqual([]);
    expect(await deliveries(subs.bob!)).toEqual([]);
    // The relay sees the same transition again (a retried delivery): the same episode.
    const ev = await db.su.query<{ id: string }>(
      `SELECT id FROM outbox_events WHERE tenant_id = $1 AND event_type = 'TaskTransitioned' AND aggregate_id = $2 ORDER BY created_at DESC LIMIT 1`,
      [tenant, m.migrationTaskId],
    );
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload FROM outbox_events WHERE id = $1`,
      [ev.rows[0]!.id],
    );
    await drain();
    for (const s of [subs.dave!, subs.carol!]) expect(await deliveries(s, m.id)).toHaveLength(1);
  });

  it('sends to whoever may complete it, opening the migration row on the lifecycle tab', async () => {
    await sender().runOnce();
    expect(await deliveries(subs.dave!, ids.mAnalytics)).toEqual([
      expect.objectContaining({ status: 'sent' }),
    ]);
    // An auditor cannot complete it: not in their queue, not sent.
    expect(await deliveries(subs.carol!, ids.mAnalytics)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    const [msg, ...more] = received('dave', dv);
    expect(more).toEqual([]);
    const item = (await itemFor(dave, ids.mAnalytics!))[0]!;
    expect(msg!.url).toBe(queueLinkPath(tenant, item.link, item.record.id));
    expect(msg!.url).toBe(
      `/t/${tenant}/i/${p.ordersInterface}?tab=lifecycle#migration-${ids.mAnalytics}`,
    );
    expect(msg!.body).toBe(`A consumer migration is ready to complete in ${item.company.name}.`);
    expect(JSON.stringify(msg)).not.toMatch(/orders|analytics|1\.0\.0/i);
    expect(received('carol', cb)).toEqual([]);
  });

  it('closed before sending: suppressed', async () => {
    const m = await migrationOf(ids.audit!);
    await cancel(m.migrationTaskId);
    await drain();
    expect(await deliveries(subs.dave!, m.id)).toEqual([
      expect.objectContaining({ status: 'pending' }),
    ]);
    const cur = await migrationOf(ids.audit!);
    await ok(
      dave.post(
        `/v1/consumer-migrations/${m.id}/complete`,
        {
          outcome: 'removed',
          consumerApplicationId: ids.audit,
          environment: 'staging',
          reason: 'Client removed',
          evidence: {
            environment: 'staging',
            origin: 'git',
            artifactUri: 'https://git.example/pr/7',
            summary: { removedIn: 'pr-7' },
          },
        },
        ifm(cur.version),
      ),
      200,
    );
    await sender().runOnce();
    expect(await deliveries(subs.dave!, m.id)).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect(received('dave', dv)).toEqual([]);
  });

  it('the responder lost the authority, or left, before sending: suppressed', async () => {
    const billing = await migrationOf(ids.billing!);
    await accept(billing.migrationTaskId);
    await drain();
    await setMembership(ids.dave!, 'role', 'auditor');
    try {
      await sender().runOnce();
    } finally {
      await setMembership(ids.dave!, 'role', 'member');
    }
    expect(await deliveries(subs.dave!, billing.id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    const ledger = await migrationOf(ids.ledger!);
    await accept(ledger.migrationTaskId);
    await drain();
    await setMembership(ids.dave!, 'state', 'suspended');
    try {
      await sender().runOnce();
    } finally {
      await setMembership(ids.dave!, 'state', 'active');
    }
    expect(await deliveries(subs.dave!, ledger.id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
    ]);
    expect(received('dave', dv)).toEqual([]);
  });

  it('another tenant and an existing subscription received nothing', async () => {
    expect(await deliveries(subs.alice!)).toEqual([]);
    expect(await deliveries(subs.bob!)).toEqual([]);
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for migration_ready items', () => {
    expect(parity.migration_ready ?? 0).toBeGreaterThan(0);
  });
});
