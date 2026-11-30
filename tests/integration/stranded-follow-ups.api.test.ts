import { startNative, stopNative } from '../support/native-api.js';
import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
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
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0098: a failed run or a blocked task waits for the person who started the latest run (or
 * created the task) or who blocked it (or, for a nonhuman blocker, created it) while they may act
 * on it; once they are suspended, gone or in a role without `task.review`, it falls to owners and
 * admins, naming that person, exactly once each, and never to ordinary teammates. Reinstating the
 * person, retrying the task or resolving the blocker removes the fallback, and browser push makes
 * the same decision at send time. Real PostgreSQL with RLS, Keycloak tokens, relay and sender.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member: starts runs, blocks tasks
let bob: ApiClient; // member here (an ordinary teammate); owner of his own tenant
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
async function subscribe(who: ApiClient, b: Browser, name: string, kinds: string[]) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds },
      h,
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
const itemsFor = async (who: ApiClient, taskId: string) =>
  (await queue(who)).filter((i) => i.record.id === taskId);

const setMembership = (user: string, col: 'state' | 'role', value: string) =>
  db.su.query(`UPDATE memberships SET ${col} = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    user,
    value,
  ]);
/** Runs `f` while dave is suspended (or, with `role`, holds that role), restoring him after. */
async function whileDave<T>(
  f: () => Promise<T>,
  change: ['state' | 'role', string] = ['state', 'suspended'],
) {
  await setMembership(ids.dave!, change[0], change[1]);
  try {
    return await f();
  } finally {
    await setMembership(ids.dave!, change[0], change[0] === 'state' ? 'active' : 'member');
  }
}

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
  tenant = await createTenant(alice, 'stranded-tenant');
  bobTenant = await createTenant(bob, 'stranded-other');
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
  await drain();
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

describe('a failed run whose initiator can no longer act (ADR-0098)', () => {
  it('waits for its initiator while they are active, and nobody else', async () => {
    const t = await newTask('Rotate the signing keys', dave);
    ids.failed = t.id;
    // Two runs recorded at the same instant: the larger id is the latest, every time.
    const at = new Date(Date.now() - 60_000);
    const runs = [
      await failedRun(t.id, ids.dave!, 'sandbox image missing.', at),
      await failedRun(t.id, ids.dave!, 'the model timed out.', at),
    ].sort();
    ids.failedRun = runs[1]!;
    await failTask(t.id);
    const mine = await itemsFor(dave, t.id);
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      kind: 'failed_run',
      actor: { type: 'you' },
      runId: ids.failedRun,
    });
    expect(mine[0]!.routedFrom).toBeUndefined();
    for (const who of [alice, carol, bob]) expect(await itemsFor(who, t.id)).toEqual([]);
  });

  it('falls to owners and admins, exactly once each, naming the initiator; teammates never see it', async () => {
    const before = await history(ids.failed!);
    await whileDave(async () => {
      for (const who of [alice, carol]) {
        const items = await itemsFor(who, ids.failed!);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          kind: 'failed_run',
          actor: { type: 'role', role: 'admin' },
          runId: ids.failedRun,
          routedFrom: { userId: ids.dave, as: 'run_initiator', reason: 'suspended' },
          link: { resource: 'task', id: ids.failed, tab: null, anchor: null },
        });
        expect(items[0]!.detail).toContain('The person who started the run is suspended');
        expect(items[0]!.detail).toContain('falls to admins and owners');
      }
      expect(await itemsFor(bob, ids.failed!)).toEqual([]);
      // Receiving the item grants nothing: an ordinary teammate still cannot see it.
      expect(await queue(bob, 'failed_run')).toEqual([]);
    });
    // Reading the queue rewrote no history: the initiator and creator stay recorded as they were.
    expect(await history(ids.failed!)).toEqual(before);
    expect(before.created_by).toBe(ids.dave);
  });

  it('falls to admins when the initiator’s role can no longer retry it', async () => {
    await whileDave(async () => {
      const [item] = await itemsFor(carol, ids.failed!);
      expect(item?.routedFrom).toEqual({
        userId: ids.dave,
        as: 'run_initiator',
        reason: 'role_cannot_review',
      });
    }, ['role', 'auditor']);
  });

  it('returns to the initiator once reinstated; the fallback disappears', async () => {
    await whileDave(async () => expect(await itemsFor(carol, ids.failed!)).toHaveLength(1));
    expect(await itemsFor(carol, ids.failed!)).toEqual([]);
    expect(await itemsFor(alice, ids.failed!)).toEqual([]);
    expect(await itemsFor(dave, ids.failed!)).toHaveLength(1);
  });

  it('disappears for everyone once an admin retries the task', async () => {
    await whileDave(async () => {
      await move(carol, ids.failed!, 'ready', 'retrying after the image fix');
      for (const who of [alice, carol, bob]) expect(await itemsFor(who, ids.failed!)).toEqual([]);
    });
    expect(await itemsFor(dave, ids.failed!)).toEqual([]);
  });

  it('a failed task with no run waits for its creator, then falls to admins', async () => {
    const t = await newTask('Migrate the queue', dave);
    await failTask(t.id);
    expect(await itemsFor(dave, t.id)).toEqual([
      expect.objectContaining({ runId: null, actor: { type: 'you' } }),
    ]);
    await whileDave(async () => {
      const [item, ...more] = await itemsFor(alice, t.id);
      expect(more).toEqual([]);
      expect(item).toMatchObject({
        runId: null,
        routedFrom: { userId: ids.dave, as: 'task_creator', reason: 'suspended' },
      });
      expect(item!.detail).toContain('The person who created the task is suspended');
      expect(await itemsFor(bob, t.id)).toEqual([]);
    });
  });
});

describe('a blocked task whose blocker can no longer act (ADR-0098)', () => {
  it('falls to owners and admins once the human who blocked it is suspended', async () => {
    const t = await newTask('Wait for the vendor', dave);
    await move(dave, t.id, 'ready', 'go');
    await move(dave, t.id, 'blocked', 'vendor contract pending');
    ids.blocked = t.id;
    const x = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM task_transitions WHERE task_id = $1 AND to_state = 'blocked'`,
        [t.id],
      )
    ).rows[0]!.id;
    expect(await itemsFor(dave, t.id)).toEqual([
      expect.objectContaining({ kind: 'blocked_task', actor: { type: 'you' }, transitionId: x }),
    ]);
    expect(await itemsFor(carol, t.id)).toEqual([]);
    const before = await history(t.id);
    await whileDave(async () => {
      for (const who of [alice, carol]) {
        const items = await itemsFor(who, t.id);
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          kind: 'blocked_task',
          actor: { type: 'role', role: 'admin' },
          transitionId: x,
          routedFrom: { userId: ids.dave, as: 'blocker', reason: 'suspended' },
        });
        expect(items[0]!.detail).toBe(
          'Blocked: vendor contract pending. The person who blocked it is suspended, so it falls to admins and owners. Resolve the blocker and move the task back to ready.',
        );
      }
      expect(await itemsFor(bob, t.id)).toEqual([]);
    });
    expect(await history(t.id)).toEqual(before);
  });

  it('disappears once an admin resolves the blocker', async () => {
    await whileDave(async () => {
      await move(alice, ids.blocked!, 'ready', 'contract signed');
      for (const who of [alice, carol]) expect(await itemsFor(who, ids.blocked!)).toEqual([]);
    });
    expect(await itemsFor(dave, ids.blocked!)).toEqual([]);
  });

  it('a nonhuman blocker routes to the creator, then to admins', async () => {
    const t = await newTask('Upgrade the database', dave);
    await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t.id]);
    await db.su.query(`UPDATE tasks SET state = 'blocked' WHERE id = $1`, [t.id]);
    await db.su.query(
      `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
       VALUES ($1, $2, $3, 'ready', 'blocked', 'agent', $4, 'needs database credentials', gen_random_uuid())`,
      [tenant, company, t.id, agent],
    );
    expect(await itemsFor(dave, t.id)).toEqual([
      expect.objectContaining({ kind: 'blocked_task', actor: { type: 'you' } }),
    ]);
    await whileDave(async () => {
      const [item, ...more] = await itemsFor(carol, t.id);
      expect(more).toEqual([]);
      expect(item).toMatchObject({
        routedFrom: { userId: ids.dave, as: 'task_creator', reason: 'suspended' },
      });
      expect(item!.detail).toContain(
        'It was blocked by an AI employee, and the person who created it is suspended',
      );
      expect(await itemsFor(bob, t.id)).toEqual([]);
    });
  });

  it('another tenant never sees these items or the tasks', async () => {
    await whileDave(async () => {
      expect(await queue(bob, undefined, bobTenant)).toEqual([]);
      await bob.get(`/v1/tasks/${ids.blocked}`, { 'X-Tenant-Id': bobTenant }).expect(404);
      // Bob is an ordinary member of this tenant: none of the fallen-back items are his.
      expect((await queue(bob)).filter((i) => i.routedFrom)).toEqual([]);
    });
  });
});

describe('browser push makes the same decision at send time (ADR-0098)', () => {
  const cb = browser();
  const dv = browser();
  const bb = browser();
  const subs: Record<string, string> = {};
  const kinds = ['failed_run', 'blocked_task'];

  beforeAll(async () => {
    await drain();
    subs.carol = await subscribe(carol, cb, 'carol', kinds);
    subs.dave = await subscribe(dave, dv, 'dave', kinds);
    subs.bob = await subscribe(bob, bb, 'bob', kinds);
  });

  async function failedByDave(title: string) {
    const t = await newTask(title, dave);
    await failedRun(t.id, ids.dave!, 'tests failed.');
    await failTask(t.id);
    await drain();
    return t.id;
  }

  it('a suspended initiator’s failed run is pushed to the admin, not to teammates', async () => {
    const id = await failedByDave('Ship the invoices');
    await whileDave(() => sender().runOnce());
    expect(await deliveries(subs.carol!, id)).toEqual([
      expect.objectContaining({ status: 'sent' }),
    ]);
    expect(await deliveries(subs.dave!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not an active member' }),
    ]);
    expect(await deliveries(subs.bob!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    const [msg, ...more] = received('carol', cb);
    expect(more).toEqual([]);
    expect(msg).toEqual({
      title: 'AI Company OS',
      body: 'A failed run needs someone to act in Acme Robotics.',
      url: `/t/${tenant}/task/${id}`,
      tag: `failed_run:${id}`,
    });
    expect(received('bob', bb)).toEqual([]);
  });

  it('reinstated before sending: the admin’s fallback is not sent; the initiator’s is', async () => {
    const id = await failedByDave('Rebuild the cache');
    await whileDave(async () => expect(await itemsFor(carol, id)).toHaveLength(1));
    await sender().runOnce();
    expect(await deliveries(subs.carol!, id)).toEqual([
      expect.objectContaining({ status: 'skipped', reason: 'not actionable by the subscriber' }),
    ]);
    expect(await deliveries(subs.dave!, id)).toEqual([expect.objectContaining({ status: 'sent' })]);
    expect(received('dave', dv)[0]?.body).toBe('A run you started failed in Acme Robotics.');
    expect(received('carol', cb)).toEqual([]);
  });

  it('retried before sending: nothing is sent', async () => {
    const id = await failedByDave('Rotate the logs');
    await whileDave(async () => {
      await move(carol, id, 'ready', 'retry');
      await sender().runOnce();
    });
    expect(await deliveries(subs.carol!, id)).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect(received('carol', cb)).toEqual([]);
  });

  it('a retry that failed again: only the current failure is pushed', async () => {
    const id = await failedByDave('Resize the images');
    await whileDave(async () => {
      await move(carol, id, 'ready', 'retry');
      await failedRun(id, ids.dave!, 'tests failed again.');
      await failTask(id);
      await drain();
      await sender().runOnce();
    });
    const rows = await deliveries(subs.carol!, id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      status: 'skipped',
      reason: 'its episode is no longer current',
    });
    expect(rows[1]).toMatchObject({ status: 'sent' });
    expect(received('carol', cb)).toHaveLength(1);
  });

  it('a suspended blocker’s task is pushed to the admin; resolved first, it is not', async () => {
    const pushed = await newTask('Wait for legal', dave);
    await move(dave, pushed.id, 'ready', 'go');
    await move(dave, pushed.id, 'blocked', 'legal review pending');
    const resolved = await newTask('Wait for finance', dave);
    await move(dave, resolved.id, 'ready', 'go');
    await move(dave, resolved.id, 'blocked', 'budget pending');
    await drain();
    await whileDave(async () => {
      await move(alice, resolved.id, 'ready', 'budget approved');
      await sender().runOnce();
    });
    expect(await deliveries(subs.carol!, pushed.id)).toEqual([
      expect.objectContaining({ status: 'sent' }),
    ]);
    expect(received('carol', cb).map((m) => m.body)).toEqual([
      'A blocked task is waiting for you in Acme Robotics.',
    ]);
    expect(await deliveries(subs.carol!, resolved.id)).toEqual([
      expect.objectContaining({ status: 'skipped' }),
    ]);
    expect(received('bob', bb)).toEqual([]);
  });
});

// ADR-0112: after every test, the push sender's record lookup agrees with the work queue.
const parity: Record<string, number> = {};
afterEach(async () => {
  for (const [k, n] of Object.entries(await expectQueueParity(api, db, tenant, native.publicUrl)))
    parity[k] = (parity[k] ?? 0) + n;
});
describe('the push record lookup (ADR-0112)', () => {
  it('agreed with the queue after every test, for failed_run, blocked_task items', () => {
    expect(parity.failed_run ?? 0).toBeGreaterThan(0);
    expect(parity.blocked_task ?? 0).toBeGreaterThan(0);
  });
});
