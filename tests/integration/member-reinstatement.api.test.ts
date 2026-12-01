import { runNativeJob } from '../support/native-api.js';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  InvitationCreated,
  Member,
  MemberList,
  MemberReinstatementImpact,
  PushSubscription,
  Task,
  TaskDetail,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

/**
 * An owner reinstates a suspended teammate (ADR-0101): the same membership comes back (identity,
 * role, design roles, history), under the same per-tenant lock as suspension, tied to the
 * suspension it ends. Real PostgreSQL with RLS, Keycloak tokens, the outbox relay and the API's
 * push sender; only the push service is a local stand-in. A task entering review (what a finished
 * agent run does) is arranged directly with its outbox event.
 */
let db: TestDatabase;
let api: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin (an owner in the race)
let dave: ApiClient; // member, suspended and reinstated
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let company: string;
let project: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const push = { server: null as Server | null, base: '', seen: [] as string[] };

const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sendPush = () => runNativeJob(db.runtimeUrl, 'send-push-deliveries', api.nativeEnv);
const rpath = (userId: string, t = tenant) => `/v1/tenants/${t}/members/${userId}/reinstatement`;
const spath = (userId: string) => `/v1/tenants/${tenant}/members/${userId}/suspension`;
const preview = (who: ApiClient, userId: string, t = tenant) => who.get(rpath(userId, t));
const reinstate = (
  who: ApiClient,
  userId: string,
  version: number | null,
  body: Record<string, unknown> = { reason: 'Back on the team' },
) => who.post(rpath(userId), body, version === null ? {} : { 'If-Match': `"${version}"` });
const suspend = (who: ApiClient, userId: string, version: number, reason = 'Away for a while') =>
  who.post(spath(userId), { reason }, { 'If-Match': `"${version}"` });
const members = async (who: ApiClient) =>
  MemberList.parse((await who.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items;
const member = async (userId: string) => (await members(alice)).find((m) => m.userId === userId)!;
const state = async (userId: string) =>
  (
    await db.su.query<{ state: string; version: number; role: string }>(
      `SELECT state, version, role FROM memberships WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, userId],
    )
  ).rows[0]!;
const reinstatements = async (userId: string) =>
  (
    await db.su.query<{ suspension_id: string; reinstated_by: string; reason: string }>(
      `SELECT suspension_id, reinstated_by, reason FROM membership_reinstatements
        WHERE tenant_id = $1 AND user_id = $2 ORDER BY created_at, id`,
      [tenant, userId],
    )
  ).rows;
const latestSuspension = async (userId: string) =>
  (
    await db.su.query<{ id: string }>(
      `SELECT id FROM membership_suspensions WHERE tenant_id = $1 AND user_id = $2
        ORDER BY created_at DESC, id DESC LIMIT 1`,
      [tenant, userId],
    )
  ).rows[0]!.id;

async function newTask(title: string, reviewerUserId?: string) {
  return Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project}/tasks`,
          { title, ...(reviewerUserId ? { reviewerUserId } : {}) },
          h,
        )
        .expect(201)
    ).body,
  );
}
async function intoReview(taskId: string) {
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1 AND state = 'proposed'`, [
    taskId,
  ]);
  await db.su.query(`UPDATE tasks SET state = 'running' WHERE id = $1`, [taskId]);
  await db.su.query(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [taskId]);
  await db.su.query(
    `INSERT INTO task_transitions (tenant_id, company_id, task_id, from_state, to_state, actor_type, actor_id, reason, correlation_id)
     VALUES ($1, $2, $3, 'running', 'in_review', 'agent', gen_random_uuid(), 'run completed unverified', gen_random_uuid())`,
    [tenant, company, taskId],
  );
  await db.su.query(
    `INSERT INTO outbox_events (tenant_id, event_type, aggregate_type, aggregate_id, aggregate_version, payload)
     VALUES ($1, 'TaskTransitioned', 'task', $2, 1, $3)`,
    [tenant, taskId, JSON.stringify({ taskId, to: 'in_review' })],
  );
}
const detail = async (taskId: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body);

beforeAll(async () => {
  push.server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      push.seen.push(req.url!);
      res.writeHead(201);
      res.end();
    });
  });
  await new Promise<void>((r) => push.server!.listen(0, '127.0.0.1', r));
  push.base = `http://127.0.0.1:${(push.server.address() as AddressInfo).port}`;
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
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
  tenant = await createTenant(alice, 'member-reinstatement');
  bobTenant = await createTenant(bob, 'member-reinstatement-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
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
  ids.alice = await me(alice);
  ids.carol = await me(carol);
  ids.dave = await me(dave);
  await alice
    .put(`/v1/tenants/${tenant}/members/${ids.dave}/design-roles`, {
      roles: ['product_designer'],
    })
    .expect(200);

  // A review dave decided before the suspension: it stays his.
  const past = await newTask('Ship the onboarding emails', ids.dave);
  await intoReview(past.id);
  const v = (await detail(past.id)).task.version;
  await dave
    .post(
      `/v1/tasks/${past.id}/transitions`,
      { to: 'accepted', reason: 'Emails render in every client' },
      { ...h, 'If-Match': `"${v}"` },
    )
    .expect(200);
  ids.past = past.id;
  ids.kept = (await newTask('Rotate the signing keys', ids.dave)).id;
  ids.moved = (await newTask('Write the incident runbook', ids.dave)).id;
  await drain(); // also creates the tenant's service principal
  ids.service = (
    await db.su.query<{ id: string }>(
      `SELECT id FROM users WHERE service_tenant_id = $1 AND kind = 'service'`,
      [tenant],
    )
  ).rows[0]!.id;

  // Dave's browser, opted in to reviews.
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  ids.sub = PushSubscription.parse(
    (
      await dave
        .post(
          '/v1/me/push-subscriptions',
          {
            endpoint: 'https://push.example.test/dave',
            keys: {
              p256dh: ecdh.getPublicKey().toString('base64url'),
              auth: randomBytes(16).toString('base64url'),
            },
            kinds: ['task_review'],
          },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    ids.sub,
    `${push.base}/dave`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);

  await suspend(alice, ids.dave, 1, 'Contract paused for Q1').expect(200);
}, 120_000);

afterAll(async () => {
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('before confirming: what a reinstatement restores', () => {
  it('only an owner may look or act; other tenants and the service identity are not members', async () => {
    for (const who of [carol]) {
      expect((await preview(who, ids.dave!).expect(403)).body.code).toBe('forbidden');
      expect((await reinstate(who, ids.dave!, 2).expect(403)).body.code).toBe('forbidden');
    }
    // The suspended person cannot act in this tenant at all.
    await preview(dave, ids.dave!).expect(404);
    await reinstate(dave, ids.dave!, 2).expect(404);
    await preview(bob, ids.dave!).expect(404);
    await reinstate(bob, ids.dave!, 2).expect(404);
    await preview(bob, ids.dave!, bobTenant).expect(404);
    await preview(alice, randomUUID()).expect(404);
    await reinstate(alice, randomUUID(), 1).expect(404);
    await alice.get(`/v1/tenants/${tenant}/members/not-a-uuid/reinstatement`).expect(400);
    await preview(alice, ids.service!).expect(404);
    expect((await reinstate(alice, ids.service!, 1).expect(403)).body.detail).toMatch(
      /service identity/,
    );
    expect(await state(ids.dave!)).toMatchObject({ state: 'suspended', version: 2 });
  });

  it('refuses an active member, a stale or missing If-Match and an empty reason', async () => {
    const active = MemberReinstatementImpact.parse(
      (await preview(alice, ids.carol!).expect(200)).body,
    );
    expect(active).toMatchObject({ canReinstate: false, elevatedRole: true });
    expect(active.blockedReason).toMatch(/active, not suspended/);
    expect(
      (await reinstate(alice, ids.carol!, active.member.version).expect(409)).body.detail,
    ).toMatch(/not suspended/);
    expect((await reinstate(alice, ids.alice!, 1).expect(409)).body.code).toBe('conflict');
    expect((await reinstate(alice, ids.dave!, 1).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    expect((await reinstate(alice, ids.dave!, null).expect(428)).body.code).toBe(
      'precondition_required',
    );
    expect((await reinstate(alice, ids.dave!, 2, { reason: '  ' }).expect(400)).body.code).toBe(
      'validation_failed',
    );
    await reinstate(alice, ids.dave!, 2, { reason: 'x', role: 'owner' }).expect(400);
    await reinstate(alice, ids.dave!, 2, { reason: 'x', confirmRole: 'member' }).expect(400);
    expect(await state(ids.dave!)).toMatchObject({ state: 'suspended', version: 2 });
    expect(await reinstatements(ids.dave!)).toEqual([]);
  });

  it('the runtime cannot write a reinstatement except through the function', async () => {
    const suspension = await latestSuspension(ids.dave!);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO membership_reinstatements (tenant_id, user_id, suspension_id, reinstated_by, reason)
           VALUES ($1, $2, $3, $4, 'x')`,
          [tenant, ids.dave, suspension, ids.alice],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(`UPDATE memberships SET state = 'active' WHERE user_id = $1`, [ids.dave]),
      ),
    ).rejects.toThrow(/permission denied/);
  });
});

describe('reinstating a suspended teammate', () => {
  it('previews the retained role, design roles and the reviews that become theirs again', async () => {
    // During the suspension one of dave's reviews was reassigned to the admin; both enter review
    // and a push is planned for dave's browser for each.
    const moved = (await detail(ids.moved!)).task;
    await alice
      .patch(
        `/v1/tasks/${ids.moved}`,
        { reviewerUserId: ids.carol },
        { ...h, 'If-Match': `"${moved.version}"` },
      )
      .expect(200);
    await intoReview(ids.kept!);
    await intoReview(ids.moved!);
    await drain();
    expect(
      (
        await db.su.query(
          `SELECT status FROM push_deliveries WHERE subscription_id = $1 AND record_id = ANY($2)`,
          [ids.sub, [ids.kept, ids.moved]],
        )
      ).rows,
    ).toEqual([{ status: 'pending' }, { status: 'pending' }]);

    const r = await preview(alice, ids.dave!).expect(200);
    expect(r.headers.etag).toBe('"2"');
    const p = MemberReinstatementImpact.parse(r.body);
    expect(p).toMatchObject({
      member: {
        userId: ids.dave,
        role: 'member',
        state: 'suspended',
        designRoles: ['product_designer'],
        version: 2,
        suspension: { by: ids.alice, reason: 'Contract paused for Q1' },
        reinstatement: null,
      },
      canReinstate: true,
      blockedReason: null,
      elevatedRole: false,
      roleCanReview: true,
      namedReviewsTruncated: false,
    });
    // The reassigned review stays with its new reviewer and is not listed.
    expect(p.namedReviews.map((t) => t.taskId)).toEqual([ids.kept]);
  });

  it('restores the same membership; history, audit, outbox and pushes follow current state', async () => {
    const r = await reinstate(alice, ids.dave!, 2, { reason: '  Contract resumed.  ' }).expect(200);
    expect(r.headers.etag).toBe('"3"');
    const m = Member.parse(r.body);
    expect(m).toMatchObject({
      userId: ids.dave,
      state: 'active',
      role: 'member',
      designRoles: ['product_designer'],
      version: 3,
      suspension: null,
      reinstatement: { by: ids.alice, reason: 'Contract resumed.' },
    });
    // Same identity, access back at the next request.
    expect(await me(dave)).toBe(ids.dave);
    await dave.get(`/v1/tenants/${tenant}/companies`).expect(200);
    await dave.get(`/v1/tasks/${ids.kept}`, h).expect(200);
    // History kept: the earlier acceptance, the suspension record, now ended by this one.
    const past = await detail(ids.past!);
    expect(past.transitions.find((t) => t.toState === 'accepted')).toMatchObject({
      actorId: ids.dave,
    });
    const suspension = await latestSuspension(ids.dave!);
    expect(await reinstatements(ids.dave!)).toEqual([
      { suspension_id: suspension, reinstated_by: ids.alice, reason: 'Contract resumed.' },
    ]);
    // Review eligibility is recomputed from the current assignments.
    expect((await detail(ids.kept!)).task.reviewerUserId).toBe(ids.dave);
    expect((await detail(ids.moved!)).task.reviewerUserId).toBe(ids.carol);
    push.seen.length = 0;
    await sendPush();
    const status = async (task: string) =>
      (
        await db.su.query<{ status: string; reason: string | null }>(
          `SELECT status, reason FROM push_deliveries WHERE subscription_id = $1 AND record_id = $2`,
          [ids.sub, task],
        )
      ).rows;
    expect(await status(ids.kept!)).toEqual([{ status: 'sent', reason: null }]);
    expect(await status(ids.moved!)).toEqual([
      { status: 'skipped', reason: 'not actionable by the subscriber' },
    ]);
    expect(push.seen).toEqual(['/dave']);
    // Audited and announced in the same transaction, without the free-text reason.
    const audit = await db.su.query<{ actor_id: string; event_metadata: Record<string, unknown> }>(
      `SELECT actor_id, event_metadata FROM audit_events WHERE tenant_id = $1 AND action = 'member.reinstated' AND resource_id = $2`,
      [tenant, ids.dave],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({
        actor_id: ids.alice,
        event_metadata: expect.objectContaining({
          suspensionId: suspension,
          version: 3,
          role: 'member',
          openNamedReviews: 1,
        }),
      }),
    ]);
    const ev = await db.su.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND event_type = 'MemberReinstated'`,
      [tenant],
    );
    expect(ev.rows).toEqual([
      { payload: expect.objectContaining({ id: ids.dave, suspensionId: suspension }) },
    ]);
    expect(JSON.stringify([audit.rows, ev.rows])).not.toMatch(/Contract resumed/);
  });

  it('shows who reinstated and why to owners and admins only', async () => {
    for (const who of [alice, carol])
      expect((await members(who)).find((x) => x.userId === ids.dave)!.reinstatement).toMatchObject({
        by: ids.alice,
        reason: 'Contract resumed.',
      });
    expect((await members(dave)).find((x) => x.userId === ids.dave)).toMatchObject({
      state: 'active',
      reinstatement: null,
      suspension: null,
    });
  });

  it('is not repeated, and a suspension without its own record cannot be ended here', async () => {
    expect((await reinstate(alice, ids.dave!, 3).expect(409)).body.detail).toMatch(/not suspended/);
    await reinstate(alice, ids.dave!, 2).expect(412);
    // Suspended outside the owner action: there is no open suspension to tie a reinstatement to.
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.dave],
    );
    try {
      const p = MemberReinstatementImpact.parse((await preview(alice, ids.dave!).expect(200)).body);
      expect(p.canReinstate).toBe(false);
      expect(p.blockedReason).toMatch(/no recorded suspension/);
      expect((await reinstate(alice, ids.dave!, 3).expect(409)).body.detail).toMatch(
        /no recorded suspension/,
      );
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.dave],
      );
    }
    // The record is immutable.
    await expect(
      db.su.query(`UPDATE membership_reinstatements SET reason = 'x' WHERE user_id = $1`, [
        ids.dave,
      ]),
    ).rejects.toThrow(/immutable/);
  });
});

describe('restoring an owner or admin', () => {
  it('requires the role to be confirmed by name', async () => {
    const v = (await member(ids.carol!)).version;
    await suspend(alice, ids.carol!, v, 'Handing over admin duties').expect(200);
    const p = MemberReinstatementImpact.parse((await preview(alice, ids.carol!).expect(200)).body);
    expect(p).toMatchObject({ elevatedRole: true, canReinstate: true, member: { role: 'admin' } });
    const missing = await reinstate(alice, ids.carol!, v + 1, { reason: 'Back' }).expect(400);
    expect(missing.body).toMatchObject({
      code: 'validation_failed',
      errors: [{ path: 'confirmRole' }],
    });
    await reinstate(alice, ids.carol!, v + 1, { reason: 'Back', confirmRole: 'owner' }).expect(400);
    expect(await state(ids.carol!)).toMatchObject({ state: 'suspended', version: v + 1 });
    const m = Member.parse(
      (
        await reinstate(alice, ids.carol!, v + 1, { reason: 'Back', confirmRole: 'admin' }).expect(
          200,
        )
      ).body,
    );
    expect(m).toMatchObject({ role: 'admin', state: 'active', version: v + 2 });
    await carol.get(`/v1/tenants/${tenant}/members`).expect(200);
  });
});

describe('races', () => {
  it('two reinstatements of the same suspension: exactly one wins', async () => {
    for (let round = 0; round < 3; round += 1) {
      const v = (await member(ids.dave!)).version;
      await suspend(alice, ids.dave!, v, `round ${round}`).expect(200);
      const other = await api.as('alice@alpha.test');
      const [a, b] = await Promise.all([
        reinstate(alice, ids.dave!, v + 1, { reason: `first ${round}` }),
        reinstate(other, ids.dave!, v + 1, { reason: `second ${round}` }),
      ]);
      expect([a.status, b.status].sort(), JSON.stringify([a.body, b.body])).toEqual([200, 412]);
      expect(await state(ids.dave!)).toMatchObject({ state: 'active', version: v + 2 });
      const suspension = await latestSuspension(ids.dave!);
      expect(
        (await reinstatements(ids.dave!)).filter((x) => x.suspension_id === suspension),
      ).toHaveLength(1);
    }
  });

  it('a reinstatement racing the suspension of the acting owner is ordered by the lock', async () => {
    await db.su.query(
      `UPDATE memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    try {
      for (let round = 0; round < 4; round += 1) {
        const dv = (await member(ids.dave!)).version;
        await suspend(alice, ids.dave!, dv, `race ${round}`).expect(200);
        const va = (await member(ids.alice!)).version;
        const [r, s] = await Promise.all([
          reinstate(alice, ids.dave!, dv + 1, { reason: `race ${round}` }),
          suspend(carol, ids.alice!, va, `race ${round}`),
        ]);
        expect(s.status, JSON.stringify(s.body)).toBe(200);
        const target = await state(ids.dave!);
        if (r.status === 200) {
          // The reinstatement took the lock first, while alice was still an active owner.
          expect(target).toMatchObject({ state: 'active', version: dv + 2 });
        } else {
          // Alice was suspended first: refused under the lock (403) or by the guard (404).
          expect([403, 404], JSON.stringify(r.body)).toContain(r.status);
          expect(target).toMatchObject({ state: 'suspended', version: dv + 1 });
        }
        expect(await state(ids.alice!)).toMatchObject({ state: 'suspended' });
        // Carol, the remaining owner, restores alice (an owner: the role is confirmed).
        const a = MemberReinstatementImpact.parse(
          (await preview(carol, ids.alice!).expect(200)).body,
        );
        await reinstate(carol, ids.alice!, a.member.version, {
          reason: `race ${round} over`,
          confirmRole: 'owner',
        }).expect(200);
        if (r.status !== 200)
          await reinstate(alice, ids.dave!, dv + 1, { reason: `race ${round} over` }).expect(200);
      }
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.carol],
      );
    }
  });
});
