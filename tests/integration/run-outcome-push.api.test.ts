import { createECDH, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import { Client, Connection } from '@temporalio/client';
import {
  InvitationCreated,
  MemberList,
  PushPayload,
  PushSubscription,
  RunAbandonmentReview,
  Task,
} from '@aicos/contracts';
import { createDb, withTenantTx, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { RuntimeService, type Ctx } from '../../apps/api/src/runtime/runtime.service.js';
import { RunOutcomeReconciler } from '../../apps/api/src/runtime/run-outcome.reconciler.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { browser, startPushReceiver, type PushReceiver } from '../support/push-receiver.js';

/**
 * ADR-0134: owners may opt one browser in to `run_outcome_unknown`. A run's uninterrupted unknown
 * period is one episode (`run_outcome_checks.unknown_episode`); its second consecutive unknown
 * observation emits one outbox event in the observation's transaction; the relay plans one
 * delivery per opted-in owner subscription; the sender re-checks the queue item, the period, the
 * subscription and the active owner role before each send and retry. Real PostgreSQL with RLS,
 * Keycloak, Temporal (a real client: a closed port is "unreachable", a run with no workflow is
 * "no history"), the outbox relay and the push sender; the push service is a local scripted
 * server. Only a healthy or ended workflow is a stub of Temporal's describe answer.
 */
let db: TestDatabase;
let api: TestApi;
let relayDb: Kysely<DB>;
let push: PushReceiver;
let alice: ApiClient; // owner
let carol: ApiClient; // second owner (an admin promoted in the database: no role-change route)
let dave: ApiClient; // admin: opted in, never an owner's item
let bob: ApiClient; // owner of another tenant, opted in there
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let agentId: string;
const ids: Record<string, string> = {};
const key = browser();
let n = 0;

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
const runtime = () => api.app.get(RuntimeService);
/** The API's own reconciler, on the real Temporal: a run with no workflow has no history. */
const noHistory = () => api.app.get(RunOutcomeReconciler);
/** A reconciler whose execution service cannot be reached. */
function unreachable() {
  const r = new RunOutcomeReconciler(
    api.deps.db,
    new Client({
      connection: Connection.lazy({ address: '127.0.0.1:1', connectTimeout: 1000 }),
      namespace: 'aicos',
    }),
    pino({ level: 'silent' }),
  );
  r.describeTimeoutMs = 2_000;
  return r;
}
/** A reconciler that sees the workflow in `status` (RUNNING: healthy; TERMINATED: ended). */
function seeing(status: string) {
  const temporal = {
    workflow: {
      getHandle: () => ({
        describe: async () => ({ status: { name: status }, closeTime: new Date() }),
      }),
    },
  } as unknown as ConstructorParameters<typeof RunOutcomeReconciler>[1];
  return new RunOutcomeReconciler(api.deps.db, temporal, pino({ level: 'silent' }));
}
const ctx = (): Ctx => ({
  scope: { tenantId: tenant, userId: ids.alice! },
  correlationId: randomUUID(),
});
const tenantHeader = (t: string) => ({ 'X-Tenant-Id': t });

/** A subscription of `who` at its own receiver path, for `kinds`. */
async function subscribe(who: ApiClient, kinds: string[], t = tenant) {
  n += 1;
  const name = `s${n}`;
  const sub = PushSubscription.parse(
    (
      await who
        .post(
          '/v1/me/push-subscriptions',
          { endpoint: `https://push.example.test/${name}`, keys: key.keys, kinds },
          tenantHeader(t),
        )
        .expect(201)
    ).body,
  );
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${name}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return { id: sub.id, name };
}
const deliveries = async (sub: string) =>
  (
    await db.su.query<{
      id: string;
      kind: string;
      record_type: string;
      record_id: string;
      episode: string;
      status: string;
      reason: string | null;
    }>(
      `SELECT id, kind, record_type, record_id, episode, status, reason FROM push_deliveries
        WHERE subscription_id = $1 ORDER BY created_at, id`,
      [sub],
    )
  ).rows;
const check = async (runId: string) =>
  (
    await db.su.query<{
      state: string;
      checks: number;
      unknown_episode: string | null;
      unknown_streak: number;
      unknown_since: Date | null;
    }>(
      `SELECT state, checks, unknown_episode, unknown_streak, unknown_since
         FROM run_outcome_checks WHERE run_id = $1`,
      [runId],
    )
  ).rows[0]!;
const persisted = async (runId: string) =>
  (
    await db.su.query<{ id: string; payload: { episode: string; runId: string } }>(
      `SELECT id, payload FROM outbox_events
        WHERE event_type = 'RunOutcomeUnknownPersisted' AND aggregate_id = $1 ORDER BY created_at`,
      [runId],
    )
  ).rows;
const hits = (name: string) => push.seen.filter((s) => s.path === `/${name}`);
const due = () =>
  db.su.query(`UPDATE push_deliveries SET not_before = now() - interval '1 second'
                WHERE status = 'pending'`);

/** A committed run whose hand-off is settled as started; no workflow was ever started for it. */
async function settledRun(title: string) {
  const t = Task.parse(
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
  await alice
    .post(
      `/v1/tasks/${t.id}/transitions`,
      { to: 'ready', reason: 'go' },
      {
        ...h,
        'If-Match': `"${t.version}"`,
      },
    )
    .expect(200);
  const c = ctx();
  const r = await withTenantTx(api.deps.db, c.scope, (trx) =>
    runtime().createRun(trx, c, t.id, agentId),
  );
  await db.su.query(
    `UPDATE run_dispatches SET state = 'started', settled_at = now() - interval '1 hour' WHERE run_id = $1`,
    [r.id],
  );
  return r.id;
}
/** Two consecutive unknown observations (unreachable, then no history): one persistent period. */
async function persistentlyUnknown(runId: string) {
  expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
  expect(await noHistory().reconcileRun(tenant, runId)).toBe('unknown');
  await drain();
}
const members = async () =>
  MemberList.parse((await alice.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items;
const setRole = (userId: string, role: string) =>
  db.su.query(`UPDATE memberships SET role = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
    role,
  ]);

beforeAll(async () => {
  push = await startPushReceiver();
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  api = await startApi(db, {
    taskQueue: `test-outcome-push-${randomUUID()}`,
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
  tenant = await createTenant(alice, 'outcome-push');
  h = tenantHeader(tenant);
  for (const who of [carol, dave]) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'admin' }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [k, who] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    ids[k] = (await who.get('/v1/me').expect(200)).body.id as string;
  await setRole(ids.carol!, 'owner');
  bobTenant = await createTenant(bob, 'outcome-push-other');
  p = await seedPortfolio(alice, tenant);
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'builder',
          name: 'Builder',
          roleTitle: 'Engineer',
          instructions: 'Build it.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  await drain();
}, 120_000);

afterAll(async () => {
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  await push?.close();
});

beforeEach(async () => {
  await drain();
  await db.su.query(`DELETE FROM push_subscriptions`);
  const c = (await members()).find((m) => m.userId === ids.carol);
  if (c?.state === 'suspended')
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/reinstatement`,
        { reason: 'Back on the team', confirmRole: 'owner' },
        { 'If-Match': `"${c.version}"` },
      )
      .expect((r) => expect(r.status, JSON.stringify(r.body)).toBe(200));
  await setRole(ids.carol!, 'owner');
  push.seen.length = 0;
});

describe('the preference', () => {
  it('is a kind a browser can ask for, and is never added for it', async () => {
    const s = await subscribe(alice, ['failed_run']);
    const list = (await alice.get('/v1/me/push-subscriptions', h).expect(200)).body as {
      items: { id: string; kinds: string[] }[];
    };
    expect(list.items.find((x) => x.id === s.id)!.kinds).toEqual(['failed_run']);
    const runId = await settledRun('Not opted in');
    await persistentlyUnknown(runId);
    expect(await deliveries(s.id)).toEqual([]);
  });
});

describe('one unknown period', () => {
  it('one transient failure sends nothing; a healthy look ends the period', async () => {
    const a = await subscribe(alice, ['run_outcome_unknown']);
    const runId = await settledRun('One blip');
    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    const first = await check(runId);
    expect(first).toMatchObject({ state: 'unknown', unknown_streak: 1 });
    expect(first.unknown_episode).toMatch(/^[0-9a-f-]{36}$/);
    await drain();
    expect(await persisted(runId)).toEqual([]);
    expect(await deliveries(a.id)).toEqual([]);

    // The workflow is seen running: the period ends; the next blip is a new period at 1 again.
    expect(await seeing('RUNNING').reconcileRun(tenant, runId)).toBe('running');
    expect(await check(runId)).toMatchObject({
      state: 'watching',
      unknown_episode: null,
      unknown_streak: 0,
    });
    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    const again = await check(runId);
    expect(again.unknown_streak).toBe(1);
    expect(again.unknown_episode).not.toBe(first.unknown_episode);
    await drain();
    expect(await deliveries(a.id)).toEqual([]);
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
  });

  it('a sustained period: one delivery per opted-in owner subscription, replay-safe', async () => {
    const a = await subscribe(alice, ['run_outcome_unknown']);
    const a2 = await subscribe(alice, ['run_outcome_unknown', 'failed_run']);
    const c = await subscribe(carol, ['run_outcome_unknown']);
    const d = await subscribe(dave, ['run_outcome_unknown']);
    const b = await subscribe(bob, ['run_outcome_unknown'], bobTenant);
    const runId = await settledRun('Lost run');

    // Unreachable, then no history: the same period, seen twice.
    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    const one = await check(runId);
    expect(await noHistory().reconcileRun(tenant, runId)).toBe('unknown');
    const two = await check(runId);
    expect(two).toMatchObject({ unknown_streak: 2, unknown_episode: one.unknown_episode });
    expect(two.unknown_since).toEqual(one.unknown_since);
    const [ev, ...moreEvents] = await persisted(runId);
    expect(moreEvents).toEqual([]);
    expect(ev!.payload).toMatchObject({ runId, episode: one.unknown_episode });

    // More checks in the same period emit nothing more.
    expect(await noHistory().reconcileRun(tenant, runId)).toBe('unknown');
    expect(await unreachable().reconcileRun(tenant, runId)).toBe('unknown');
    expect((await check(runId)).unknown_streak).toBe(4);
    expect(await persisted(runId)).toHaveLength(1);

    await drain();
    // Relay replay: the same event delivered again plans nothing new.
    await db.su.query(
      `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
       SELECT tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload
         FROM outbox_events WHERE id = $1`,
      [ev!.id],
    );
    await drain();
    const episode = `outcome_unknown:${one.unknown_episode}`;
    for (const s of [a, a2, c]) {
      const rows = await deliveries(s.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'run_outcome_unknown',
        record_type: 'agent_run',
        record_id: runId,
        episode,
        status: 'pending',
      });
    }
    // An admin, and another tenant's owner, are never planned for.
    expect(await deliveries(d.id)).toEqual([]);
    expect(await deliveries(b.id)).toEqual([]);

    expect(await sender().runOnce()).toMatchObject({ claimed: 3, sent: 3 });
    for (const s of [a, a2, c]) {
      const [hit, ...more] = hits(s.name);
      expect(more).toEqual([]);
      const payload = PushPayload.parse(key.decrypt(hit!.body));
      expect(payload.url).toBe(`/t/${tenant}/run/${runId}#outcome-unknown-h`);
      expect(payload.body).toMatch(/^A run’s outcome is still unknown in .+\.$/);
      expect(payload.body).not.toContain('Lost run');
    }
    // Nothing more on a later pass or a later check.
    expect(await noHistory().reconcileRun(tenant, runId)).toBe('unknown');
    await drain();
    expect(await sender().runOnce()).toMatchObject({ claimed: 0 });
  });

  it('a healthy interval, then a second sustained incident, alerts again', async () => {
    const a = await subscribe(alice, ['run_outcome_unknown']);
    const runId = await settledRun('Twice lost');
    await persistentlyUnknown(runId);
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    const firstEpisode = (await deliveries(a.id))[0]!.episode;

    expect(await seeing('RUNNING').reconcileRun(tenant, runId)).toBe('running');
    await persistentlyUnknown(runId);
    const rows = await deliveries(a.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.episode).not.toBe(firstEpisode);
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    expect(hits(a.name)).toHaveLength(2);
  });

  it('a delivery whose period ended before it was sent is skipped', async () => {
    const a = await subscribe(alice, ['run_outcome_unknown']);
    const runId = await settledRun('Ended before sending');
    await persistentlyUnknown(runId);
    expect(await seeing('RUNNING').reconcileRun(tenant, runId)).toBe('running');
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, skipped: 1 });
    expect((await deliveries(a.id))[0]).toMatchObject({ status: 'skipped' });
    expect(hits(a.name)).toEqual([]);
  });
});

describe('during 429 backoff, the retry is suppressed by', () => {
  /** Carol's subscription, a persistent run, and a first attempt answered 429. */
  async function backoff(title: string) {
    const c = await subscribe(carol, ['run_outcome_unknown']);
    const runId = await settledRun(title);
    push.respond(c.name, { status: 429 }, { status: 201 });
    await persistentlyUnknown(runId);
    expect(await sender().runOnce()).toMatchObject({ claimed: 1, retried: 1 });
    expect(hits(c.name)).toHaveLength(1);
    return { c, runId };
  }
  async function suppressed(c: { id: string; name: string }, reason: string | RegExp) {
    await due();
    const pass = await sender().runOnce();
    expect(pass.sent).toBe(0);
    expect(hits(c.name)).toHaveLength(1);
    const rows = await deliveries(c.id);
    if (rows.length) expect(rows[0]).toMatchObject({ status: 'skipped', reason });
  }

  it('recovery', async () => {
    const { c, runId } = await backoff('Recovered in backoff');
    expect(await seeing('TERMINATED').reconcileRun(tenant, runId)).toBe('recovered');
    await suppressed(c, 'not actionable by the subscriber');
  });

  it('an owner’s manual closure', async () => {
    const { c, runId } = await backoff('Closed in backoff');
    await runtime().requestCancellation(ctx(), runId);
    const rev = RunAbandonmentReview.parse(
      (await alice.get(`/v1/agent-runs/${runId}/abandonment`, h).expect(200)).body,
    ).observation!.revision;
    await alice
      .post(
        `/v1/agent-runs/${runId}/abandon`,
        { runId, checkRevision: rev, reason: 'Execution service lost the run.' },
        h,
      )
      .expect(200);
    expect((await check(runId)).state).toBe('abandoned');
    await suppressed(c, 'not actionable by the subscriber');
  });

  it('the owner’s demotion', async () => {
    const { c } = await backoff('Demoted in backoff');
    await setRole(ids.carol!, 'admin');
    await suppressed(c, 'not actionable by the subscriber');
  });

  it('the owner’s suspension', async () => {
    const { c } = await backoff('Suspended in backoff');
    const m = (await members()).find((x) => x.userId === ids.carol)!;
    await alice
      .post(
        `/v1/tenants/${tenant}/members/${ids.carol}/suspension`,
        { reason: 'Away for a while' },
        { 'If-Match': `"${m.version}"` },
      )
      .expect(200);
    await suppressed(c, 'not an active member');
  });

  it('unsubscribing', async () => {
    const { c } = await backoff('Unsubscribed in backoff');
    await carol.delete(`/v1/me/push-subscriptions/${c.id}`, h).expect(204);
    await suppressed(c, /.*/);
    expect(await deliveries(c.id)).toEqual([]);
  });

  it('and still sends once the period holds', async () => {
    const { c } = await backoff('Still unknown in backoff');
    await due();
    expect(await sender().runOnce()).toMatchObject({ sent: 1 });
    expect(hits(c.name)).toHaveLength(2);
  });
});
