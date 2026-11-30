import { startNative, stopNative } from '../support/native-api.js';
import { createECDH, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  Agent,
  AgentRun,
  InvitationCreated,
  MemberList,
  PushPayload,
  PushSubscription,
  queueLinkPath,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { WorkQueueService } from '../../apps/api/src/operations/work-queue.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0117: requested rework (ADR-0112) as an opt-in browser push. Sending work back plans one
 * delivery per subscription of the person the work queue routes it to (the reviewed run's
 * initiator, else the creator, else owners and admins), with the rework transition as the
 * episode; the sender re-checks the subscriber's own queue item for that exact rework on every
 * attempt. The notification is generic and opens the task's run preview (`#start-run`); nothing
 * starts. Real PostgreSQL with RLS, Keycloak, Temporal (no worker on the task queue, so a started
 * run stays queued), the outbox relay and the push sender; the push service is a scripted local
 * HTTP server. Only what a run produces (it succeeding, its task reaching review) is arranged
 * directly; every decision under test goes through the public API.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner: reviews dave's work
let dave: ApiClient; // member: creates and starts the work
let p: Portfolio;
let tenant: string;
let other: string; // a second tenant dave belongs to
let otherCompany: string;
let h: Record<string, string>;
let agent: Agent;
const ids: Record<string, string> = {};
const taskQueue = `test-rework-push-${randomUUID()}`;
const dv = browser();
const al = browser();
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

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
  b: ReturnType<typeof browser>,
  name: string,
  kinds = ['rework_requested'],
  headers = h,
) {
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
const rows = async (sub: string) =>
  (
    await db.su.query<{ status: string; reason: string | null; attempts: number; episode: string }>(
      `SELECT status, reason, attempts, episode FROM push_deliveries WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const due = (sub: string) =>
  db.su.query(
    `UPDATE push_deliveries SET not_before = now() - interval '1 second' WHERE subscription_id = $1`,
    [sub],
  );
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);

const detail = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
const startRun = (taskId: string, who: ApiClient) =>
  who.post(
    `/v1/tasks/${taskId}/runs`,
    { agentId: agent.id },
    { ...h, 'Idempotency-Key': randomUUID() },
  );
/** What the worker records when a run finishes: the run succeeds and its task goes to review. */
async function finish(runId: string, taskId: string) {
  await db.su.query(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [runId],
  );
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [taskId]);
}
/** A task dave created and started, its run finished and in review; the relay drained. */
async function reviewed(title: string) {
  const t = Task.parse(
    (
      await dave
        .post(
          `/v1/projects/${p.analyticsProject}/tasks`,
          { title, description: 'Do it', acceptanceCriteria: ['Done'] },
          h,
        )
        .expect(201)
    ).body,
  );
  await dave
    .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
    .expect(200);
  const run = AgentRun.parse((await startRun(t.id, dave).expect(202)).body);
  await finish(run.id, t.id);
  await drain();
  return { id: t.id, run: run.id };
}
/** Alice sends it back for changes, naming the reviewed run; returns the rework transition. */
async function rework(taskId: string, runId: string, reason = 'Totals are wrong for refunds') {
  const v = (await detail(taskId)).task.version;
  await alice
    .post(`/v1/tasks/${taskId}/transitions`, { to: 'ready', reason, reviewedRunId: runId }, ifm(v))
    .expect(200);
  return (await detail(taskId)).transitions.findLast((x) => x.fromState === 'in_review')!;
}
const memberVersion = async (userId: string) =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items.find(
    (m) => m.userId === userId,
  )!.version;
async function suspend(userId: string) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away for a while' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
}
async function reinstate(userId: string) {
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      { reason: 'Back on the team' },
      { 'If-Match': `"${await memberVersion(userId)}"` },
    )
    .expect(200);
}
const runsOn = async (transitionId: string) =>
  Number(
    (
      await db.su.query(`SELECT count(*) FROM agent_runs WHERE feedback_transition_id = $1`, [
        transitionId,
      ])
    ).rows[0].count,
  );

beforeAll(async () => {
  push = await startPushReceiver();
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    taskQueue,
    env: {
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:ops@example.test',
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
    },
  });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  tenant = await createTenant(alice, 'rework-push');
  other = await createTenant(alice, 'rework-push-other');
  for (const t of [tenant, other]) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${t}/invitations`, { role: 'member' }).expect(201)).body,
    );
    await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = (await alice.get('/v1/me').expect(200)).body.id as string;
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;
  otherCompany = (
    await alice
      .post(`/v1/tenants/${other}/companies`, { slug: 'other', name: 'Other Co' })
      .expect(201)
  ).body.id;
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
  await drain();
}, 180_000);
afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  await push?.close();
});
let n = 0;
let subs: { dave: string; alice: string; dn: string; an: string };
beforeEach(async () => {
  await db.su.query(`DELETE FROM push_subscriptions WHERE tenant_id = $1`, [tenant]);
  if (
    MemberList.parse(
      (await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
    ).items.find((m) => m.userId === ids.dave)!.state === 'suspended'
  )
    await reinstate(ids.dave);
  n += 1;
  const dn = `d${n}`;
  const an = `a${n}`;
  subs = {
    dave: await subscribe(dave, dv, dn),
    alice: await subscribe(alice, al, an),
    dn,
    an,
  };
  push.seen.length = 0;
});

describe('requested rework reaches the person who starts it (ADR-0117)', () => {
  it('two real members: one generic notification to the starter, opening the run preview without starting work', async () => {
    const r = await reviewed('Partial refunds');
    const x = await rework(r.id, r.run, 'Secret reviewer detail: invoice 4471 is wrong');
    await drain();
    // Planned for dave's subscription only: alice reviewed it and is not the one who starts it.
    expect(await rows(subs.dave)).toEqual([
      { status: 'pending', reason: null, attempts: 0, episode: `rework:${x.id}` },
    ]);
    expect(await rows(subs.alice)).toEqual([]);

    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(hits(subs.dn)).toHaveLength(1);
    expect(hits(subs.an)).toHaveLength(0);
    const payload = PushPayload.parse(dv.decrypt(hits(subs.dn)[0]!.body));
    expect(payload).toEqual({
      title: 'AI Company OS',
      body: 'Requested rework is waiting for you to start in Acme.',
      url: `/t/${tenant}/task/${r.id}#start-run`,
      tag: `rework_requested:${r.id}`,
    });
    // Nothing of the reviewer's note or evidence on the lock screen.
    expect(JSON.stringify(payload)).not.toMatch(/Secret|4471|invoice/);
    // The link is the queue item's own link: the task's run preview.
    const item = await api.app
      .get(WorkQueueService)
      .item({ tenantId: tenant, userId: ids.dave }, 'member', 'rework_requested', r.id);
    expect(item).toMatchObject({ transitionId: x.id, link: { anchor: 'rework' } });
    expect(payload.url).toBe(queueLinkPath(tenant, item!.link, r.id));
    // Sending (and opening the preview) starts nothing: the task is still Ready, with no run.
    expect(await runsOn(x.id)).toBe(0);
    expect((await detail(r.id)).task.state).toBe('ready');
    expect((await rows(subs.dave))[0]).toMatchObject({ status: 'sent', attempts: 1 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(
      (await expectQueueParity(api, db, tenant, native.publicUrl)).rework_requested,
    ).toBeGreaterThan(0);
  });

  it('a replayed event plans nothing new, and two racing senders make one HTTP attempt', async () => {
    const r = await reviewed('Replay and race');
    const x = await rework(r.id, r.run);
    await drain();
    // The same rework announced again (a replayed or a later event about the same task).
    for (let i = 0; i < 2; i += 1)
      await db.su.query(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
         VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
        [tenant, r.id, JSON.stringify({ taskId: r.id, to: 'ready' })],
      );
    await drain();
    expect(await rows(subs.dave)).toHaveLength(1);
    expect((await rows(subs.dave))[0]!.episode).toBe(`rework:${x.id}`);
    const passes = await Promise.all([sender().runOnce(), sender().runOnce()]);
    expect(passes.reduce((a, b) => a + b.claimed, 0)).toBe(1);
    expect(passes.reduce((a, b) => a + b.sent, 0)).toBe(1);
    expect(hits(subs.dn)).toHaveLength(1);
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
    expect(hits(subs.dn)).toHaveLength(1);
  });

  it('stranded at planning: the initiator and creator suspended, it is planned for owners and admins only', async () => {
    const r = await reviewed('Stranded rework');
    await suspend(ids.dave);
    try {
      const x = await rework(r.id, r.run);
      await drain();
      expect(await rows(subs.dave)).toEqual([]);
      expect(await rows(subs.alice)).toEqual([
        { status: 'pending', reason: null, attempts: 0, episode: `rework:${x.id}` },
      ]);
      expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
      const payload = PushPayload.parse(al.decrypt(hits(subs.an)[0]!.body));
      expect(payload.body).toMatch(/^Requested rework needs someone to start it in /);
      expect(payload.url).toBe(`/t/${tenant}/task/${r.id}#start-run`);
      expect(hits(subs.dn)).toHaveLength(0);
    } finally {
      await reinstate(ids.dave);
    }
  });

  it('another tenant’s delivery naming this tenant’s task, with the same episode, never sends', async () => {
    const r = await reviewed('Isolated rework push');
    const x = await rework(r.id, r.run);
    await drain();
    await db.su.query(`DELETE FROM push_deliveries WHERE subscription_id = $1`, [subs.dave]);
    const name = `elsewhere${n}`;
    const sub = await subscribe(dave, dv, name, ['rework_requested'], { 'X-Tenant-Id': other });
    const event = (
      await db.su.query<{ id: string }>(
        `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload, published_at)
         VALUES ($1, 'TaskTransitioned', 'task', $2, 1, '{}', now()) RETURNING id`,
        [other, r.id],
      )
    ).rows[0]!.id;
    await db.su.query(
      `INSERT INTO push_deliveries (tenant_id, subscription_id, company_id, kind, record_type, record_id, episode, event_id)
       VALUES ($1, $2, $3, 'rework_requested', 'task', $4, $5, $6)`,
      [other, sub, otherCompany, r.id, `rework:${x.id}`, event],
    );
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect(await rows(sub)).toMatchObject([
      { status: 'skipped', reason: 'not actionable by the subscriber', attempts: 0 },
    ]);
    expect(hits(name)).toHaveLength(0);
  });
});

describe('during a retry’s backoff, each change stops it: zero further HTTP attempts', () => {
  async function backedOff(title: string) {
    const r = await reviewed(title);
    const x = await rework(r.id, r.run);
    await drain();
    push.respond(subs.dn, { status: 429 });
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    expect(hits(subs.dn)).toHaveLength(1);
    return { ...r, x };
  }
  async function stopped(reason: string) {
    await due(subs.dave);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1, sent: 0 });
    expect((await rows(subs.dave))[0]).toMatchObject({ status: 'skipped', reason, attempts: 1 });
    expect(hits(subs.dn)).toHaveLength(1);
  }

  it('the run started', async () => {
    const r = await backedOff('Started meanwhile');
    AgentRun.parse((await startRun(r.id, dave).expect(202)).body);
    expect(await runsOn(r.x.id)).toBe(1);
    await stopped('not actionable by the subscriber');
  });

  it('the rework superseded by a newer review and a newer rework', async () => {
    const r = await backedOff('Superseded rework');
    const next = AgentRun.parse((await startRun(r.id, dave).expect(202)).body);
    await finish(next.id, r.id);
    const newer = await rework(r.id, next.id, 'Still off by one cent');
    // The stale delivery is re-checked before the relay plans the newer one.
    await stopped('its episode is no longer current');
    // The newer rework is its own episode, with its own delivery, sent once.
    await drain();
    expect((await rows(subs.dave)).map((d) => [d.episode, d.status])).toEqual([
      [`rework:${r.x.id}`, 'skipped'],
      [`rework:${newer.id}`, 'pending'],
    ]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, sent: 1 });
    expect(hits(subs.dn)).toHaveLength(2);
  });

  it('an actionable failed handoff stands for it', async () => {
    const r = await backedOff('Handoff stands for it');
    const v = (await detail(r.id)).task.version;
    await db.su.query(
      `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, state, created_by, failed_at, failure_code, failure_reason)
       VALUES ($1,$2,$3,$4,$5, now() + interval '1 day', 'failed', $6, now(), 'not_ready', 'The task was not ready.')`,
      [tenant, p.company, r.id, agent.id, v, ids.dave],
    );
    await stopped('not actionable by the subscriber');
  });

  it('the opt-in turned off', async () => {
    await backedOff('Opt-in turned off');
    // What re-saving this browser's opt-in without the kind writes.
    await db.su.query(`UPDATE push_subscriptions SET kinds = ARRAY['approval'] WHERE id = $1`, [
      subs.dave,
    ]);
    await stopped('kind turned off');
  });

  it('the recipient suspended', async () => {
    await backedOff('Recipient suspended');
    await suspend(ids.dave);
    try {
      await stopped('not an active member');
    } finally {
      await reinstate(ids.dave);
    }
  });
});
