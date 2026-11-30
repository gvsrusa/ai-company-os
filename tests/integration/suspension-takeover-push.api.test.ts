import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  MemberList,
  PushPayload,
  PushSubscription,
  Task,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

/**
 * ADR-0104: suspending the person a failed or blocked task waits for hands it to owners and
 * admins (ADR-0098), and the committed MemberSuspended event now tells them: one takeover push
 * per opted-in owner or admin per suspension and task episode, re-checked at send time (the
 * suspension still open, the task still in that failure or blocking episode, the item still in
 * the subscriber's queue), and coordinated with a still-pending original delivery so each of
 * them gets one alert. A replay, a reinstatement, an unblock or a retry that failed differently
 * suppresses the stale episode; ordinary teammates and other tenants get nothing; task history
 * keeps naming the original initiator or blocker. Real PostgreSQL with RLS, Keycloak, the
 * outbox relay and the push sender.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member: starts runs, blocks tasks; the one suspended
let bob: ApiClient; // ordinary member here; owner of his own tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
let agent: string;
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
  t: string = tenant,
) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds },
      { 'X-Tenant-Id': t },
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
const deliveries = async (sub: string, recordId: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; episode: string }>(
      `SELECT status, reason, episode FROM push_deliveries
        WHERE subscription_id = $1 AND record_id = $2 ORDER BY created_at, id`,
      [sub, recordId],
    )
  ).rows;
const received = (name: string, b: Browser) =>
  push.seen.filter((s) => s.path === `/${name}`).map((s) => PushPayload.parse(b.decrypt(s.body)));

const queue = async (who: ApiClient, kind?: string, t = tenant) =>
  WorkQueuePage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/work-queue?limit=100${kind ? `&kind=${kind}` : ''}`)
        .expect(200)
    ).body,
  ).items;

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
/** The task's current version (read directly: the arranged runs carry no recorded limits). */
const version = async (id: string) =>
  (await db.su.query<{ version: number }>(`SELECT version FROM tasks WHERE id = $1`, [id])).rows[0]!
    .version;
async function newTask(title: string, by: ApiClient) {
  return Task.parse(
    (await by.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body,
  );
}
async function move(who: ApiClient, taskId: string, to: string, reason: string) {
  const v = await version(taskId);
  await who.post(`/v1/tasks/${taskId}/transitions`, { to, reason }, ifm(v)).expect(200);
}
async function taskEvent(taskId: string, to: string) {
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
    [tenant, taskId, JSON.stringify({ taskId, to })],
  );
}
/** A run as the worker records it, started by `initiator`, failed with `reason`. */
async function failedRun(taskId: string, initiator: string, reason: string, at = new Date()) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, usage, state, ended_at, outcome, failure_reason, created_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,'{}',ARRAY['task_details'],$8,'{"steps":1,"toolCalls":0,"promptTokens":0,"completionTokens":0,"costMicros":0}','failed',$9,'failed',$10,$9) RETURNING id`,
      [
        tenant,
        company,
        project,
        taskId,
        agent,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        initiator,
        at,
        reason,
      ],
    )
  ).rows[0]!.id;
}
/** What the worker does when a run fails: the task fails with a transition and an event. */
async function failTask(taskId: string) {
  for (const s of ['ready', 'running', 'failed'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [taskId, s]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
     VALUES ($1, $2, $3, 'running', 'failed', 'agent', $4, 'run failed', gen_random_uuid())`,
    [tenant, company, taskId, agent],
  );
  await taskEvent(taskId, 'failed');
}
const history = async (taskId: string) =>
  (
    await db.su.query<{ transitions: string; runs: string; created_by: string }>(
      `SELECT (SELECT string_agg(id || ':' || to_state || ':' || actor_type || ':' || actor_id, ',' ORDER BY created_at, id) FROM task_transitions WHERE task_id = $1) AS transitions,
              (SELECT string_agg(id || ':' || initiated_by, ',' ORDER BY created_at, id) FROM agent_runs WHERE task_id = $1) AS runs,
              (SELECT created_by FROM tasks WHERE id = $1) AS created_by`,
      [taskId],
    )
  ).rows[0]!;

const member = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!;
async function suspendDave(reason = 'Away for a while') {
  const v = (await member(ids.dave!)).version;
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${ids.dave}/suspension`,
      { reason },
      {
        'If-Match': `"${v}"`,
      },
    )
    .expect(200);
}
async function reinstateDave() {
  const v = (await member(ids.dave!)).version;
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${ids.dave}/reinstatement`,
      { reason: 'Back on the team' },
      { 'If-Match': `"${v}"` },
    )
    .expect(200);
}
const daveState = async () => (await member(ids.dave!)).state;
/** The takeover deliveries (ADR-0104) of a subscription for one task. */
const takeovers = async (sub: string, recordId: string) =>
  (await deliveries(sub, recordId)).filter((d) => d.episode.startsWith('takeover:'));
const originals = async (sub: string, recordId: string) =>
  (await deliveries(sub, recordId)).filter((d) => !d.episode.startsWith('takeover:'));
/** What a browser received about one task. */
const about = (name: string, b: Browser, id: string) =>
  received(name, b).filter((m) => m.tag.endsWith(`:${id}`));
const TAKEOVER = 'Open work from a suspended teammate is now yours in Acme Robotics.';
const kinds = ['failed_run', 'blocked_task'];
const ab = browser();
const cb = browser();
const dv = browser();
const bb = browser();
const bo = browser();
const subs: Record<string, string> = {};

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
  tenant = await createTenant(alice, 'takeover-tenant');
  bobTenant = await createTenant(bob, 'takeover-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
    [bob, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [n, c] of [
    ['alice', alice],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id as string;
  company = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme Robotics' })
      .expect(201)
  ).body.id;
  project = (
    await alice
      .post(`/v1/companies/${company}/projects`, { slug: 'core', name: 'Core' }, h)
      .expect(201)
  ).body.id;
  agent = (
    await alice
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug: 'cody',
          name: 'Cody',
          roleTitle: 'Engineer',
          instructions: 'Do the work.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id;
  // Bob's own tenant has a company, so its subscription could be planned for if isolation broke.
  await bob
    .post(`/v1/tenants/${bobTenant}/companies`, { slug: 'beta', name: 'Beta Works' })
    .expect(201);
  await drain();
  subs.alice = await subscribe(alice, ab, 'alice', kinds);
  subs.carol = await subscribe(carol, cb, 'carol', kinds);
  subs.dave = await subscribe(dave, dv, 'dave', kinds);
  subs.bob = await subscribe(bob, bb, 'bob', kinds);
  subs.bobOther = await subscribe(bob, bo, 'bob-other', kinds, bobTenant);
}, 120_000);
afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});
beforeEach(async () => {
  if ((await daveState()) === 'suspended') await reinstateDave();
  await drain();
  await sender().runOnce();
  push.seen.length = 0;
});

async function failedByDave(title: string) {
  const t = await newTask(title, dave);
  await failedRun(t.id, ids.dave!, 'tests failed.');
  await failTask(t.id);
  await drain();
  return t.id;
}
async function blockedByDave(title: string) {
  const t = await newTask(title, dave);
  await move(dave, t.id, 'ready', 'go');
  await move(dave, t.id, 'blocked', 'vendor contract pending');
  await drain();
  return t.id;
}
/** Nothing reached the ordinary teammate or the other tenant's subscription about the task. */
async function nobodyElse(id: string) {
  for (const d of await takeovers(subs.bob!, id))
    expect(d).toMatchObject({ status: 'skipped', reason: 'not actionable by the subscriber' });
  expect(await deliveries(subs.bobOther!, id)).toEqual([]);
  expect(about('bob', bb, id)).toEqual([]);
  expect(about('bob-other', bo, id)).toEqual([]);
}

describe('suspension after the original push was sent', () => {
  it('owners and admins each get one takeover alert; history keeps the original initiator', async () => {
    const id = await failedByDave('Ship the invoices');
    await sender().runOnce();
    expect(await originals(subs.dave!, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
    expect(await originals(subs.alice!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    const before = await history(id);
    push.seen.length = 0;

    await suspendDave();
    await drain();
    await sender().runOnce();
    for (const [name, b, sub] of [
      ['alice', ab, subs.alice!],
      ['carol', cb, subs.carol!],
    ] as const) {
      expect(await takeovers(sub, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
      expect(about(name, b, id)).toEqual([
        {
          title: 'AI Company OS',
          body: TAKEOVER,
          url: `/t/${tenant}/task/${id}`,
          tag: `failed_run:${id}`,
        },
      ]);
    }
    expect(await takeovers(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
    ]);
    await nobodyElse(id);
    // Nothing was rewritten: the run initiator and task creator are still Dave.
    expect(await history(id)).toEqual(before);
    const [item] = (await queue(alice, 'failed_run')).filter((i) => i.record.id === id);
    expect(item?.routedFrom).toEqual({
      userId: ids.dave,
      as: 'run_initiator',
      reason: 'suspended',
    });

    // A replayed suspension event plans nothing new and alerts nobody again.
    const ev = (
      await db.su.query<{ payload: unknown; aggregate_version: number }>(
        `SELECT payload, aggregate_version FROM outbox_events
          WHERE tenant_id = $1 AND event_type = 'MemberSuspended' ORDER BY created_at DESC LIMIT 1`,
        [tenant],
      )
    ).rows[0]!;
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       VALUES ($1, 'MemberSuspended', 'membership', $2, $3, $4)`,
      [tenant, ids.dave, ev.aggregate_version, JSON.stringify(ev.payload)],
    );
    push.seen.length = 0;
    await drain();
    await sender().runOnce();
    expect(await takeovers(subs.alice!, id)).toHaveLength(1);
    expect(about('alice', ab, id)).toEqual([]);
    expect(about('carol', cb, id)).toEqual([]);
  });

  it('a blocked task is handed over the same way', async () => {
    const id = await blockedByDave('Wait for the vendor');
    await sender().runOnce();
    push.seen.length = 0;
    await suspendDave();
    await drain();
    await sender().runOnce();
    expect(about('alice', ab, id)).toEqual([
      expect.objectContaining({ body: TAKEOVER, tag: `blocked_task:${id}` }),
    ]);
    expect(about('carol', cb, id)).toHaveLength(1);
    await nobodyElse(id);
  });
});

describe('suspension while the original push is still pending', () => {
  it('each owner and admin gets one alert: the takeover stands for the original', async () => {
    const id = await failedByDave('Rebuild the cache');
    expect(await originals(subs.alice!, id)).toEqual([
      expect.objectContaining({ status: 'pending' }),
    ]);
    await suspendDave();
    await drain();
    await sender().runOnce();
    for (const [name, b, sub] of [
      ['alice', ab, subs.alice!],
      ['carol', cb, subs.carol!],
    ] as const) {
      expect(await originals(sub, id)).toEqual([
        expect.objectContaining({ status: 'skipped', reason: 'superseded by the takeover alert' }),
      ]);
      expect(await takeovers(sub, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
      expect(about(name, b, id)).toEqual([expect.objectContaining({ body: TAKEOVER })]);
    }
    expect(await originals(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
    ]);
    await nobodyElse(id);
  });
});

describe('stale takeover episodes are suppressed', () => {
  it('reinstated before sending: no takeover alert; the work is Dave’s again', async () => {
    const id = await failedByDave('Rotate the logs');
    await sender().runOnce();
    push.seen.length = 0;
    await suspendDave();
    await drain();
    await reinstateDave();
    await sender().runOnce();
    for (const sub of [subs.alice!, subs.carol!])
      expect(await takeovers(sub, id)).toEqual([
        expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
      ]);
    expect(about('alice', ab, id)).toEqual([]);
    expect(about('carol', cb, id)).toEqual([]);
    expect((await queue(dave, 'failed_run')).filter((i) => i.record.id === id)).toHaveLength(1);
  });

  it('unblocked before sending: nothing is sent', async () => {
    const id = await blockedByDave('Wait for legal');
    await sender().runOnce();
    push.seen.length = 0;
    await suspendDave();
    await drain();
    await move(alice, id, 'ready', 'legal signed off');
    await sender().runOnce();
    for (const sub of [subs.alice!, subs.carol!])
      expect(await takeovers(sub, id)).toEqual([expect.objectContaining({ status: 'skipped' })]);
    expect(about('alice', ab, id)).toEqual([]);
    expect(about('carol', cb, id)).toEqual([]);
  });

  it('retried and failed differently: the takeover is stale; only the new failure is pushed', async () => {
    const id = await failedByDave('Resize the images');
    await sender().runOnce();
    push.seen.length = 0;
    await suspendDave();
    await drain();
    await move(carol, id, 'ready', 'retry');
    await failedRun(id, ids.dave!, 'out of disk.');
    await failTask(id);
    await drain();
    await sender().runOnce();
    for (const [name, b, sub] of [
      ['alice', ab, subs.alice!],
      ['carol', cb, subs.carol!],
    ] as const) {
      expect(await takeovers(sub, id)).toEqual([
        expect.objectContaining({ status: 'skipped', reason: 'its episode is no longer current' }),
      ]);
      // The new failure is its own episode, pushed once as a failed run that fell to admins.
      expect(about(name, b, id)).toEqual([
        expect.objectContaining({ body: 'A failed run needs someone to act in Acme Robotics.' }),
      ]);
    }
    await nobodyElse(id);
  });

  it('a later suspension of the same person is a new takeover', async () => {
    const id = await failedByDave('Renew the certificate');
    await sender().runOnce();
    await suspendDave('first');
    await drain();
    await sender().runOnce();
    await reinstateDave();
    push.seen.length = 0;
    await suspendDave('second');
    await drain();
    await sender().runOnce();
    const rows = await takeovers(subs.alice!, id);
    expect(rows.map((r) => r.status)).toEqual(['sent', 'sent']);
    expect(new Set(rows.map((r) => r.episode)).size).toBe(2);
    expect(about('alice', ab, id)).toEqual([expect.objectContaining({ body: TAKEOVER })]);
  });
});

describe('who is not told', () => {
  it('a person whose role could not act: nothing changed hands, so no takeover is planned', async () => {
    const id = await failedByDave('Audit the ledger');
    await sender().runOnce();
    const role = (r: string) =>
      db.su.query(`UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2`, [
        tenant,
        ids.dave,
        r,
      ]);
    await role('auditor');
    try {
      await suspendDave();
      await drain();
      expect(await takeovers(subs.alice!, id)).toEqual([]);
      await reinstateDave();
    } finally {
      await role('member');
    }
  });
});
