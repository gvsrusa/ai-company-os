import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  PushPayload,
  PushSubscription,
  RunIntent,
  Task,
  TaskDetail,
  TaskTransitionResult,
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
 * Failed handoffs in the work queue (ADR-0056 amendment): a run authorized in advance that did not
 * start shows its reason to whoever may now start it, until a later run start, a replacement
 * intent or the task's closure. Real PostgreSQL, Keycloak tokens and Temporal; a second API whose
 * Temporal address answers nothing makes the dispatch refusal. The push service is a local
 * stand-in that decrypts what it receives with the browser's keys.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let apiDown: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let daveDown: ApiClient; // dave, through the API whose dispatch is refused
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const taskQueue = `test-handoff-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const inAWeek = () => new Date(Date.now() + 6 * 86_400_000).toISOString();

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
async function drain() {
  const r = createOutboxRelay({
    db: relayDb,
    log: pino({ level: 'silent' }),
    loopbackTargets: true,
  });
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function subscribe(who: ApiClient, b: ReturnType<typeof browser>, path: string) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${path}`, keys: b.keys, kinds: ['failed_run'] },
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
    await db.su.query<{ status: string; reason: string | null; kind: string; episode: string }>(
      `SELECT status, reason, kind, episode FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at`,
      [subscriptionId],
    )
  ).rows;

// ---------------------------------------------------------------- tasks and intents
async function task(title: string): Promise<Task> {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Done'] },
          h,
        )
        .expect(201)
    ).body,
  );
}
const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
async function startRun(taskId: string, who = alice): Promise<AgentRun> {
  return AgentRun.parse(
    (
      await who
        .post(
          `/v1/tasks/${taskId}/runs`,
          { agentId: agent.id },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
}
/** A task alice created that ran once and now waits for review. */
async function reviewed(title: string) {
  const t = await task(title);
  await alice
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const run = await startRun(t.id);
  await db.su.query(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [run.id],
  );
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [t.id]);
  return t.id;
}
async function dependOn(taskId: string, depId: string) {
  await alice
    .post(`/v1/tasks/${taskId}/dependencies`, { dependsOnTaskId: depId, reason: 'needs it' }, h)
    .expect(201);
}
/** W waits for one dependency D, and dave authorized W's run in advance. */
async function waiting(title: string) {
  const w = await task(title);
  const d = await reviewed(`${title}: dependency`);
  await dependOn(w.id, d);
  const v = (await detail(w.id)).task.version;
  const intent = RunIntent.parse(
    (
      await dave
        .put(`/v1/tasks/${w.id}/run-intent`, { agentId: agent.id, expiresAt: inAWeek() }, ifm(v))
        .expect(200)
    ).body,
  );
  return { w: w.id, d, intent: intent.id };
}
async function accept(taskId: string, who: ApiClient) {
  const v = (await detail(taskId)).task.version;
  return TaskTransitionResult.parse(
    (
      await who
        .post(`/v1/tasks/${taskId}/transitions`, { to: 'accepted', reason: 'meets it' }, ifm(v))
        .expect(200)
    ).body,
  );
}
/** W's intent fails because W was edited after the authorization; W stays proposed. */
async function failedByEdit(title: string) {
  const x = await waiting(title);
  const v = (await detail(x.w)).task.version;
  await alice.patch(`/v1/tasks/${x.w}`, { title: `${title} (new scope)` }, ifm(v)).expect(200);
  const r = await accept(x.d, dave);
  expect(r.runIntents[0]).toMatchObject({ intentId: x.intent, status: 'failed' });
  return x;
}
const queue = async (who: ApiClient, t = tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?kind=failed_handoff&limit=100`)
        .expect(200)
    ).body,
  ).items;
const handoffFor = async (who: ApiClient, taskId: string) =>
  (await queue(who)).find((i) => i.record.id === taskId);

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
  const env = {
    VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
    VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
    VAPID_SUBJECT: 'mailto:ops@example.test',
    ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
  };
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, { taskQueue, env });
  apiDown = await startApi(db, { taskQueue, env: { ...env, TEMPORAL_ADDRESS: '127.0.0.1:9' } });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  daveDown = await apiDown.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'handoff-tenant');
  bobTenant = await createTenant(bob, 'handoff-other');
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id;
  agent = Agent.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: 'fixer',
            name: 'Fixer',
            roleTitle: 'Engineer',
            instructions: 'Fix it.',
            allowedTools: ['task_details'],
            modelRoute: 'ollama:qwen3:4b',
          },
          h,
        )
        .expect(201)
    ).body,
  );
  await drain(); // setup events plan nothing: nobody subscribed yet
}, 120_000);

afterAll(async () => {
  await relayDb?.destroy();
  await apiDown?.close();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('failed handoffs in the work queue', () => {
  it('a ready task whose authorized run was refused at dispatch appears, is pushed once, and clears on a later start', async () => {
    const daveB = browser();
    const aliceB = browser();
    const daveSub = await subscribe(dave, daveB, 'dave-handoff');
    const aliceSub = await subscribe(alice, aliceB, 'alice-handoff');
    const x = await waiting('Dispatch refused');

    const r = await accept(x.d, daveDown);
    expect(r.runIntents[0]).toMatchObject({ intentId: x.intent, status: 'failed' });
    const reason = r.runIntents[0]!.failureReason!;
    expect((await detail(x.w)).task.state).toBe('ready');

    const item = await handoffFor(dave, x.w);
    expect(item).toMatchObject({
      kind: 'failed_handoff',
      approvalKind: null,
      record: { type: 'task', id: x.w, title: 'Dispatch refused' },
      actor: { type: 'you' },
      company: { id: p.company },
      project: { id: p.analyticsProject },
      runId: null,
      link: { resource: 'task', id: x.w, tab: null, anchor: 'handoff' },
    });
    expect(item!.detail).toContain('Fixer did not start');
    expect(item!.detail).toContain(reason.replace(/\.$/, ''));
    // The author still may start runs: nobody else is asked.
    expect(await handoffFor(alice, x.w)).toBeUndefined();
    // Unfiltered, the item is in dave's queue once.
    const all = WorkQueuePage.parse(
      (
        await dave
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?limit=100`)
          .expect(200)
      ).body,
    ).items.filter((i) => i.record.id === x.w);
    expect(all.map((i) => i.kind)).toEqual(['failed_handoff']);

    // Push: planned for every failed-run subscriber, sent only to the one whose queue has it.
    await drain();
    expect(await deliveries(daveSub)).toEqual([
      { status: 'pending', reason: null, kind: 'failed_run', episode: `run_intent:${x.intent}` },
    ]);
    push.seen.length = 0;
    expect(await sender().runOnce()).toMatchObject({ sent: 1, skipped: 1, failed: 0 });
    expect(await deliveries(daveSub)).toMatchObject([{ status: 'sent' }]);
    expect(await deliveries(aliceSub)).toMatchObject([
      { status: 'skipped', reason: 'not actionable by the subscriber' },
    ]);
    const got = push.seen.filter((s) => s.path.startsWith('/dave-handoff'));
    expect(got).toHaveLength(1);
    expect(PushPayload.parse(daveB.decrypt(got[0]!.body))).toEqual({
      title: 'AI Company OS',
      body: 'An authorized run did not start in Acme.',
      // The queue link's anchor travels with the push (ADR-0096).
      url: `/t/${tenant}/task/${x.w}#handoff`,
      tag: `failed_handoff:${x.w}`,
    });

    // A replayed event plans nothing new and sends nothing.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1, 'TaskRunIntentFailed', 'task', $2, 1, $3)`,
      [tenant, x.w, JSON.stringify({ taskId: x.w, intentId: x.intent, code: 'not_ready' })],
    );
    await drain();
    expect(await deliveries(daveSub)).toHaveLength(1);
    expect(await sender().runOnce()).toMatchObject({ claimed: 0, sent: 0 });

    // Someone starts the run: the handoff is resolved.
    await startRun(x.w, dave);
    expect(await handoffFor(dave, x.w)).toBeUndefined();
    await db.su.query('DELETE FROM push_subscriptions WHERE id = ANY($1)', [[daveSub, aliceSub]]);
  });

  it('an author who lost run.start is not shown it; members who may start runs are', async () => {
    const x = await waiting('Demoted author');
    const demote = (role: string) =>
      db.su.query(`UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2`, [
        tenant,
        ids.dave,
        role,
      ]);
    await demote('auditor');
    try {
      // Dave is an auditor now, so alice is the only one left who may review her own work.
      const r = await accept(x.d, alice);
      expect(r.runIntents[0]).toMatchObject({ status: 'failed' });
      expect(await handoffFor(dave, x.w)).toBeUndefined();
      const item = await handoffFor(alice, x.w);
      expect(item).toMatchObject({
        kind: 'failed_handoff',
        actor: { type: 'role', role: 'member' },
      });
      expect(item!.detail).toContain('can no longer start runs');
      // An auditor never sees one.
      expect(await handoffFor(carol, x.w)).toBeUndefined();
    } finally {
      await demote('member');
    }
    // Once the author may start runs again, the handoff is theirs alone.
    expect(await handoffFor(dave, x.w)).toMatchObject({ actor: { type: 'you' } });
    expect(await handoffFor(alice, x.w)).toBeUndefined();
  });

  it('a replacement intent resolves it', async () => {
    const x = await failedByEdit('Replaced');
    expect((await detail(x.w)).task.state).toBe('proposed');
    expect(await handoffFor(dave, x.w)).toMatchObject({ actor: { type: 'you' } });
    // A new dependency, then a fresh authorization for the current version.
    await dependOn(x.w, await reviewed('Replaced: second dependency'));
    const v = (await detail(x.w)).task.version;
    await dave
      .put(`/v1/tasks/${x.w}/run-intent`, { agentId: agent.id, expiresAt: inAWeek() }, ifm(v))
      .expect(200);
    expect(await handoffFor(dave, x.w)).toBeUndefined();
  });

  it('closing the task resolves it', async () => {
    const x = await failedByEdit('Closed');
    expect(await handoffFor(dave, x.w)).toBeDefined();
    const v = (await detail(x.w)).task.version;
    await alice
      .post(`/v1/tasks/${x.w}/transitions`, { to: 'cancelled', reason: 'not needed' }, ifm(v))
      .expect(200);
    expect(await handoffFor(dave, x.w)).toBeUndefined();
  });

  it('another tenant gets 404 and never sees the handoff', async () => {
    const x = await failedByEdit('Isolated');
    expect(await handoffFor(dave, x.w)).toBeDefined();
    await bob
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue?kind=failed_handoff`)
      .expect(404);
    expect((await queue(bob, bobTenant)).some((i) => i.record.id === x.w)).toBe(false);
    await bob.get(`/v1/tasks/${x.w}`, { 'X-Tenant-Id': bobTenant }).expect(404);
  });

  it('rejects an unknown kind and a failed-handoff push opt-in', async () => {
    await dave
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue?kind=handoff`)
      .expect(400);
    await dave
      .post(
        '/v1/me/push-subscriptions',
        {
          endpoint: 'https://push.example.test/bad-kind',
          keys: browser().keys,
          kinds: ['failed_handoff'],
        },
        h,
      )
      .expect(400);
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for failed_handoff items', () => {
    expect(parity.failed_handoff ?? 0).toBeGreaterThan(0);
  });
});
