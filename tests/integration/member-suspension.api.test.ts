import { startNative, stopNative } from '../support/native-api.js';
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
  MemberSuspensionImpact,
  PushSubscription,
  Task,
  TaskDetail,
  WorkQueuePage,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';

/**
 * An owner suspends a departing teammate (ADR-0096). Real PostgreSQL with RLS, Keycloak tokens,
 * the outbox relay and the API's push sender; only the push service is a local stand-in. A task
 * entering review (what a finished agent run does) is arranged directly with its outbox event.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin (an owner in the race)
let dave: ApiClient; // member, the departing teammate; owner of his own tenant
let bob: ApiClient; // owner of another tenant
let tenant: string;
let bobTenant: string;
let daveTenant: string;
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
const sender = () => api.app.get(PushSender);
const path = (userId: string, t = tenant) => `/v1/tenants/${t}/members/${userId}/suspension`;
const preview = (who: ApiClient, userId: string, t = tenant) => who.get(path(userId, t));
const suspend = (
  who: ApiClient,
  userId: string,
  version: number | null,
  reason = 'Left the team',
) => who.post(path(userId), { reason }, version === null ? {} : { 'If-Match': `"${version}"` });
const members = async (who: ApiClient) =>
  MemberList.parse((await who.get(`/v1/tenants/${tenant}/members`).expect(200)).body).items;
const member = async (userId: string) => (await members(alice)).find((m) => m.userId === userId)!;
const restore = (userId: string) =>
  db.su.query(`UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
  ]);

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
  tenant = await createTenant(alice, 'member-suspension');
  bobTenant = await createTenant(bob, 'member-suspension-other');
  daveTenant = await createTenant(dave, 'member-suspension-dave');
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

  // A review dave decided before leaving: his acceptance is part of the record.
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
  // Open work naming dave reviewer, and a review he may decide as any member.
  ids.named1 = (await newTask('Rotate the signing keys', ids.dave)).id;
  await intoReview(ids.named1);
  ids.named2 = (await newTask('Write the incident runbook', ids.dave)).id;
  ids.notNamed = (await newTask('Tune the cache', ids.alice)).id;
  ids.open = (await newTask('Migrate billing tables')).id;
  await drain(); // the setup's events; also creates the tenant's service principal
  ids.service = (
    await db.su.query<{ id: string }>(
      `SELECT id FROM users WHERE service_tenant_id = $1 AND kind = 'service'`,
      [tenant],
    )
  ).rows[0]!.id;
}, 120_000);

afterAll(async () => {
  await relayDb?.destroy();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('before confirming: what a suspension leaves behind', () => {
  it('lists the open tasks naming them reviewer, with the member version as ETag', async () => {
    const r = await preview(alice, ids.dave!).expect(200);
    const p = MemberSuspensionImpact.parse(r.body);
    expect(r.headers.etag).toBe('"1"');
    expect(p).toMatchObject({
      member: { userId: ids.dave, role: 'member', state: 'active', version: 1, suspension: null },
      canSuspend: true,
      blockedReason: null,
      namedReviewsTruncated: false,
    });
    expect(p.namedReviews.map((t) => t.taskId).sort()).toEqual([ids.named1, ids.named2].sort());
    expect(p.namedReviews.find((t) => t.taskId === ids.named1)).toMatchObject({
      title: 'Rotate the signing keys',
      state: 'in_review',
      companyId: company,
      companyName: 'Acme Robotics',
    });
  });

  it('says why yourself cannot be suspended', async () => {
    const p = MemberSuspensionImpact.parse((await preview(alice, ids.alice!).expect(200)).body);
    expect(p.canSuspend).toBe(false);
    expect(p.blockedReason).toMatch(/cannot suspend yourself/);
  });

  it('only an owner may look or act; other tenants and the service identity are not members', async () => {
    for (const who of [carol, dave]) {
      expect((await preview(who, ids.dave!).expect(403)).body.code).toBe('forbidden');
      expect((await suspend(who, ids.dave!, 1).expect(403)).body.code).toBe('forbidden');
    }
    // Another tenant: the same 404 as a tenant that does not exist.
    await preview(bob, ids.dave!).expect(404);
    await suspend(bob, ids.dave!, 1).expect(404);
    // Bob's own tenant does not contain dave.
    await preview(bob, ids.dave!, bobTenant).expect(404);
    await preview(alice, randomUUID()).expect(404);
    await suspend(alice, randomUUID(), 1).expect(404);
    await alice.get(`/v1/tenants/${tenant}/members/not-a-uuid/suspension`).expect(400);
    // The service principal is not in the directory, and it cannot be suspended.
    await preview(alice, ids.service!).expect(404);
    const svc = await suspend(alice, ids.service!, 1).expect(403);
    expect(svc.body.detail).toMatch(/service identity/);
    expect(
      (
        await db.su.query(`SELECT state FROM memberships WHERE tenant_id = $1 AND user_id = $2`, [
          tenant,
          ids.service,
        ])
      ).rows[0],
    ).toEqual({ state: 'active' });
  });

  it('refuses a stale or missing If-Match, an empty reason and yourself', async () => {
    expect((await suspend(alice, ids.dave!, 2).expect(412)).body.code).toBe('precondition_failed');
    expect((await suspend(alice, ids.dave!, null).expect(428)).body.code).toBe(
      'precondition_required',
    );
    expect((await suspend(alice, ids.dave!, 1, '   ').expect(400)).body.code).toBe(
      'validation_failed',
    );
    await alice.post(path(ids.dave!), { reason: 'x', extra: 1 }, { 'If-Match': '"1"' }).expect(400);
    expect((await suspend(alice, ids.alice!, 1).expect(409)).body.detail).toMatch(/yourself/);
    // Nothing changed.
    expect(await member(ids.dave!)).toMatchObject({ state: 'active', version: 1 });
  });

  it('the runtime cannot change a membership except through the suspension function', async () => {
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(`UPDATE memberships SET state = 'suspended' WHERE user_id = $1`, [ids.dave]),
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      asRuntime(db.runtimeUrl, { userId: ids.alice!, tenantId: tenant }, (c) =>
        c.query(
          `INSERT INTO membership_suspensions (tenant_id, user_id, suspended_by, reason) VALUES ($1, $2, $3, 'x')`,
          [tenant, ids.dave, ids.alice],
        ),
      ),
    ).rejects.toThrow(/permission denied/);
    // No path leaves a tenant without an active owner.
    await expect(
      db.su.query(
        `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.alice],
      ),
    ).rejects.toThrow(/keeps at least one active owner/);
  });
});

describe('suspending a teammate', () => {
  it('ends access at the next request, stops pushes and keeps the work history', async () => {
    // A live session and a pending push for a review dave may decide as a member.
    const ecdh = createECDH('prime256v1');
    ecdh.generateKeys();
    const sub = PushSubscription.parse(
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
    );
    await db.su.query(`SET session_replication_role = replica`);
    await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
      sub.id,
      `${push.base}/dave`,
    ]);
    await db.su.query(`SET session_replication_role = DEFAULT`);
    await intoReview(ids.open!);
    await drain();
    const pending = await db.su.query<{ status: string }>(
      `SELECT status FROM push_deliveries WHERE subscription_id = $1 AND record_id = $2`,
      [sub.id, ids.open],
    );
    expect(pending.rows).toEqual([{ status: 'pending' }]);
    await dave.get(`/v1/tenants/${tenant}/companies`).expect(200);
    const auditBefore = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND actor_id = $2`,
      [tenant, ids.dave],
    );

    const r = await suspend(alice, ids.dave!, 1, '  Contract ended on 28 November.  ').expect(200);
    expect(r.headers.etag).toBe('"2"');
    const m = Member.parse(r.body);
    expect(m).toMatchObject({ userId: ids.dave, state: 'suspended', role: 'member', version: 2 });
    expect(m.suspension).toMatchObject({ by: ids.alice, reason: 'Contract ended on 28 November.' });

    // The same login is refused in this tenant: reads, writes, and its own push.
    await dave.get(`/v1/tenants/${tenant}/companies`).expect(404);
    await dave.get(`/v1/tasks/${ids.open}`, h).expect(404);
    await dave.post(`/v1/projects/${project}/tasks`, { title: 'One more thing' }, h).expect(404);
    const { body: meBody } = await dave.get('/v1/me').expect(200);
    expect(meBody.memberships).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tenantId: tenant, state: 'suspended' }),
        expect.objectContaining({ tenantId: daveTenant, state: 'active', role: 'owner' }),
      ]),
    );
    push.seen.length = 0;
    await sender().runOnce();
    expect(
      (
        await db.su.query<{ status: string; reason: string }>(
          `SELECT status, reason FROM push_deliveries WHERE subscription_id = $1 AND record_id = $2`,
          [sub.id, ids.open],
        )
      ).rows,
    ).toEqual([{ status: 'skipped', reason: 'not an active member' }]);
    expect(push.seen.filter((p) => p.startsWith('/dave'))).toEqual([]);

    // Their membership elsewhere is unaffected.
    const dh = { 'X-Tenant-Id': daveTenant };
    await dave.get(`/v1/tenants/${daveTenant}/companies`).expect(200);
    await dave
      .post(`/v1/tenants/${daveTenant}/companies`, { slug: 'dave-co', name: 'Dave Co' }, dh)
      .expect(201);

    // Past decisions stay attributable: the acceptance, its receipt, the audit trail, the name.
    const past = await detail(ids.past!);
    expect(past.transitions.find((t) => t.toState === 'accepted')).toMatchObject({
      actorType: 'human',
      actorId: ids.dave,
    });
    expect(
      (
        await db.su.query(`SELECT reviewer_id FROM task_acceptance_receipts WHERE task_id = $1`, [
          ids.past,
        ])
      ).rows,
    ).toEqual([{ reviewer_id: ids.dave }]);
    const auditAfter = await db.su.query(
      `SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1 AND actor_id = $2`,
      [tenant, ids.dave],
    );
    expect(auditAfter.rows).toEqual(auditBefore.rows);
    expect((await members(alice)).find((x) => x.userId === ids.dave)).toMatchObject({
      displayName: expect.any(String),
      state: 'suspended',
    });
    // The named tasks keep naming him until someone reassigns them.
    expect((await detail(ids.named1!)).task.reviewerUserId).toBe(ids.dave);

    // Actor and reason are recorded together with the state change, and audited.
    expect(
      (
        await db.su.query(
          `SELECT suspended_by, reason FROM membership_suspensions WHERE tenant_id = $1 AND user_id = $2`,
          [tenant, ids.dave],
        )
      ).rows,
    ).toEqual([{ suspended_by: ids.alice, reason: 'Contract ended on 28 November.' }]);
    const audit = await db.su.query<{ actor_id: string; event_metadata: Record<string, unknown> }>(
      `SELECT actor_id, event_metadata FROM audit_events WHERE tenant_id = $1 AND action = 'member.suspended' AND resource_id = $2`,
      [tenant, ids.dave],
    );
    expect(audit.rows).toEqual([
      expect.objectContaining({
        actor_id: ids.alice,
        event_metadata: expect.objectContaining({ openNamedReviews: 2, version: 2 }),
      }),
    ]);
    // The reason is free text: it is not copied into the audit trail or the outbox.
    expect(JSON.stringify(audit.rows)).not.toMatch(/Contract ended/);
    const ev = await db.su.query<{ payload: unknown }>(
      `SELECT payload FROM outbox_events WHERE tenant_id = $1 AND event_type = 'MemberSuspended'`,
      [tenant],
    );
    expect(ev.rows).toHaveLength(1);
    expect(JSON.stringify(ev.rows)).not.toMatch(/Contract ended/);
  });

  it('the named reviews surface for reassignment to owners and admins (ADR-0094)', async () => {
    for (const who of [alice, carol]) {
      const q = WorkQueuePage.parse(
        (
          await who
            .at(native.publicUrl)
            .get(`/v1/tenants/${tenant}/work-queue?kind=reviewer_unavailable`)
            .expect(200)
        ).body,
      ).items;
      expect(q.map((i) => i.record.id).sort()).toEqual([ids.named1, ids.named2].sort());
    }
  });

  it('shows who suspended and why to owners and admins only', async () => {
    for (const who of [alice, carol])
      expect((await members(who)).find((x) => x.userId === ids.dave)!.suspension).toMatchObject({
        by: ids.alice,
        reason: 'Contract ended on 28 November.',
      });
    await db.su.query(
      `UPDATE memberships SET role = 'member' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    try {
      const seen = (await members(carol)).find((x) => x.userId === ids.dave)!;
      expect(seen).toMatchObject({ state: 'suspended', suspension: null });
    } finally {
      await db.su.query(
        `UPDATE memberships SET role = 'admin' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, ids.carol],
      );
    }
  });

  it('a suspended membership is not suspended again; a stale version is refused first', async () => {
    expect((await suspend(alice, ids.dave!, 2).expect(409)).body.detail).toMatch(/not active/);
    await suspend(alice, ids.dave!, 1).expect(412);
    const p = MemberSuspensionImpact.parse((await preview(alice, ids.dave!).expect(200)).body);
    expect(p).toMatchObject({ canSuspend: false, member: { state: 'suspended', version: 2 } });
  });
});

describe('two owners suspending each other', () => {
  it('serializes: one wins, the other is refused, an active owner always remains', async () => {
    await db.su.query(
      `UPDATE memberships SET role = 'owner' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, ids.carol],
    );
    for (let round = 0; round < 4; round += 1) {
      const [va, vc] = [(await member(ids.alice!)).version, (await member(ids.carol!)).version];
      const [a, c] = await Promise.all([
        suspend(alice, ids.carol!, vc, `round ${round}`),
        suspend(carol, ids.alice!, va, `round ${round}`),
      ]);
      const statuses = [a.status, c.status].sort();
      // The loser is refused under the lock (403), or by the guard when it arrives after (404).
      expect(statuses[0], JSON.stringify([a.body, c.body])).toBe(200);
      expect([403, 404]).toContain(statuses[1]);
      const owners = await db.su.query<{ user_id: string }>(
        `SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner' AND state = 'active'`,
        [tenant],
      );
      expect(owners.rows).toHaveLength(1);
      const loser = a.status === 200 ? ids.carol! : ids.alice!;
      expect(owners.rows[0]!.user_id).not.toBe(loser);
      const refused = a.status === 200 ? c : a;
      expect(['forbidden', 'not_found']).toContain(refused.body.code);
      await restore(loser);
    }
  });
});
