import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  CoworkSessionCreated,
  InvitationCreated,
  SessionAppended,
  SessionMessagePage,
  SessionRecent,
  Task,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 14 security negatives (ADR-0228): sessions are personal to their creator inside one
 * project of their tenant. Real tokens, real RLS; runs are queued on a task queue nobody polls.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const setState = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    tenant,
    state,
  ]);
const create = async (who: ApiClient, project: string, title: string, headers = h) =>
  CoworkSessionCreated.parse(
    (
      await who
        .post(
          `/v1/projects/${project}/cowork-sessions`,
          { title, clientSessionId: randomUUID() },
          headers,
        )
        .expect(201)
    ).body,
  ).session.id;
const append = (who: ApiClient, session: string, body: Record<string, unknown>, headers = h) =>
  who.post(
    `/v1/cowork-sessions/${session}/messages`,
    { clientMessageId: randomUUID(), body: 'text', ...body },
    headers,
  );

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `cowork-sessions-idle-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-sessions-sec');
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
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      { ...h, 'If-Match': '"0"' },
    )
    .expect(200);
  ids.agent = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Analyst',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id;
  const task = Task.parse(
    (
      await alice
        .post(`/v1/projects/${p.analyticsProject}/tasks`, { title: 'Analytics work' }, h)
        .expect(201)
    ).body,
  );
  ids.analyticsTask = task.id;
  await alice
    .post(
      `/v1/tasks/${task.id}/transitions`,
      { to: 'ready', reason: 'go' },
      { ...h, 'If-Match': '"1"' },
    )
    .expect(200);
  ids.analyticsRun = AgentRun.parse(
    (await alice.post(`/v1/tasks/${task.id}/runs`, { agentId: ids.agent }, h).expect(202)).body,
  ).id;
  ids.commerce = await create(alice, p.commerceProject, 'Commerce notes');
  ids.analytics = await create(alice, p.analyticsProject, 'Analytics notes');
  ids.daveSession = await create(dave, p.commerceProject, 'Dave notes');
  for (let i = 0; i < 3; i++)
    await append(alice, ids.commerce, { expectedRevision: i, body: `c${i}` }).expect(201);
  ids.bobTenant = await createTenant(bob, 'cowork-sessions-sec-b');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob
      .post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'bobco', name: 'Bob Co' })
      .expect(201)
  ).body.id;
  ids.bobProject = (
    await bob
      .post(`/v1/companies/${ids.bobCompany}/projects`, { slug: 'bobwork', name: 'Bob work' }, bh)
      .expect(201)
  ).body.id;
  ids.bobTask = (
    await bob.post(`/v1/projects/${ids.bobProject}/tasks`, { title: 'Bob task' }, bh).expect(201)
  ).body.id;
  ids.bobSession = await create(bob, ids.bobProject, 'Bob notes', bh);
  await append(bob, ids.bobSession, { expectedRevision: 0 }, bh).expect(201);
  await append(bob, ids.bobSession, { expectedRevision: 1 }, bh).expect(201);
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork session isolation', () => {
  it('is not disclosed to another tenant, an anonymous caller or another member', async () => {
    for (const path of [
      `/v1/cowork-sessions/${ids.commerce}`,
      `/v1/cowork-sessions/${ids.commerce}/messages`,
    ]) {
      await bob.get(path, bh).expect(404);
      await bob.get(path, h).expect(404);
      await dave.get(path, h).expect(404);
      await api.anon.get(path, h).expect(401);
    }
    await bob.get(`/v1/companies/${p.company}/cowork-sessions`, bh).expect(404);
    await bob.get(`/v1/projects/${p.commerceProject}/cowork-sessions`, bh).expect(404);
    await alice.get(`/v1/companies/${ids.bobCompany}/cowork-sessions`, h).expect(404);
    await alice.get(`/v1/cowork-sessions/${ids.bobSession}`, h).expect(404);
    // Another member's recents never list Alice's sessions, even with the same company.
    const daves = SessionRecent.parse(
      (await dave.get(`/v1/companies/${p.company}/cowork-sessions`, h).expect(200)).body,
    );
    expect(daves.items.map((s) => s.id)).toEqual([ids.daveSession]);
    // Writes by others are refused as not found; nothing changes.
    await append(dave, ids.commerce, { expectedRevision: 3 }).expect(404);
    await append(bob, ids.commerce, { expectedRevision: 3 }, bh).expect(404);
    await dave.delete(`/v1/cowork-sessions/${ids.commerce}`, h).expect(404);
    await dave
      .put(
        `/v1/cowork-sessions/${ids.commerce}/draft`,
        { body: 'x', clientMessageId: randomUUID(), baseRevision: 0 },
        { ...h, 'If-Match': '"0"' },
      )
      .expect(404);
    await alice.get(`/v1/cowork-sessions/${ids.commerce}`, h).expect(200);
  });

  it('refuses creating a session in another tenant’s project', async () => {
    for (const [headers] of [[h], [bh]])
      await alice
        .post(
          `/v1/projects/${ids.bobProject}/cowork-sessions`,
          { title: 'x', clientSessionId: randomUUID() },
          headers,
        )
        .expect((r) => expect([403, 404]).toContain(r.status));
    await alice
      .post(
        `/v1/projects/${randomUUID()}/cowork-sessions`,
        { title: 'x', clientSessionId: randomUUID() },
        h,
      )
      .expect(404);
  });

  it('lets an auditor read but never create, append, draft or delete', async () => {
    const list = SessionRecent.parse(
      (await carol.get(`/v1/companies/${p.company}/cowork-sessions`, h).expect(200)).body,
    );
    expect(list.items).toEqual([]);
    await carol
      .post(
        `/v1/projects/${p.commerceProject}/cowork-sessions`,
        { title: 'x', clientSessionId: randomUUID() },
        h,
      )
      .expect(403);
    await append(carol, ids.commerce, { expectedRevision: 3 }).expect(403);
    await carol.delete(`/v1/cowork-sessions/${ids.commerce}`, h).expect(403);
    await carol.delete(`/v1/cowork-sessions/${ids.commerce}/draft`, h).expect(403);
  });

  it('hides recents, titles and history once membership is suspended between list and open', async () => {
    const before = SessionRecent.parse(
      (await dave.get(`/v1/companies/${p.company}/cowork-sessions`, h).expect(200)).body,
    );
    expect(before.items[0]!.title).toBe('Dave notes');
    await setState(ids.dave, 'suspended');
    try {
      await dave.get(`/v1/companies/${p.company}/cowork-sessions`, h).expect(404);
      await dave.get(`/v1/cowork-sessions/${ids.daveSession}`, h).expect(404);
      await dave.get(`/v1/cowork-sessions/${ids.daveSession}/messages`, h).expect(404);
      await append(dave, ids.daveSession, { expectedRevision: 0 }).expect(404);
      // At the database: a suspended person's rows are invisible and unwritable.
      await asRuntime(db.runtimeUrl, { userId: ids.dave, tenantId: tenant }, async (c) => {
        expect((await c.query(`SELECT id FROM cowork_sessions`)).rows).toEqual([]);
      });
    } finally {
      await setState(ids.dave, 'active');
    }
    await dave.get(`/v1/cowork-sessions/${ids.daveSession}`, h).expect(200);
  });

  it('refuses cursors of a sibling session, another list or another tenant', async () => {
    const page = SessionMessagePage.parse(
      (await alice.get(`/v1/cowork-sessions/${ids.commerce}/messages?limit=1`, h).expect(200)).body,
    );
    expect(page.olderCursor).toBeTruthy();
    const sibling = await alice
      .get(
        `/v1/cowork-sessions/${ids.analytics}/messages?cursor=${encodeURIComponent(page.olderCursor!)}`,
        h,
      )
      .expect(400);
    expect(sibling.body.code).toBe('invalid_cursor');
    const bobs = SessionMessagePage.parse(
      (await bob.get(`/v1/cowork-sessions/${ids.bobSession}/messages?limit=1`, bh).expect(200))
        .body,
    );
    const foreign = await alice
      .get(
        `/v1/cowork-sessions/${ids.commerce}/messages?cursor=${encodeURIComponent(bobs.olderCursor!)}`,
        h,
      )
      .expect(400);
    expect(foreign.body.code).toBe('invalid_cursor');
    // A company recents cursor is not a project list cursor.
    await create(alice, p.commerceProject, 'Third');
    const recents = SessionRecent.parse(
      (await alice.get(`/v1/companies/${p.company}/cowork-sessions?limit=1`, h).expect(200)).body,
    );
    const r = await alice
      .get(
        `/v1/projects/${p.commerceProject}/cowork-sessions?cursor=${encodeURIComponent(recents.nextCursor!)}`,
        h,
      )
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('refuses cross-project runs and foreign records as references, and grants no run authority', async () => {
    for (const ref of [
      { kind: 'run', id: ids.analyticsRun },
      { kind: 'task', id: ids.analyticsTask },
      { kind: 'task', id: ids.bobTask },
    ]) {
      const r = await append(alice, ids.commerce, {
        expectedRevision: 3,
        references: [ref],
      }).expect(400);
      expect(r.body.errors[0].path).toBe('references.0.id');
    }
    // In its own project the run is a retained reference: a pointer, nothing more.
    const ok = SessionAppended.parse(
      (
        await append(alice, ids.analytics, {
          expectedRevision: 0,
          references: [{ kind: 'run', id: ids.analyticsRun }],
        }).expect(201)
      ).body,
    );
    expect(ok.message.references[0]).toMatchObject({
      kind: 'run',
      status: 'retained',
      title: 'Analytics work',
      state: 'queued',
    });
    const runs = await db.su.query(`SELECT count(*)::int AS n FROM agent_runs`);
    expect(runs.rows[0].n).toBe(1);
  });

  it('enforces owner-only writes at the database', async () => {
    /** Runs one statement in its own savepoint and returns the error message, if any. */
    const attempt = (user: string, sql: string, params: unknown[] = []) =>
      asRuntime(db.runtimeUrl, { userId: user, tenantId: tenant }, async (c) => {
        try {
          const r = await c.query(sql, params);
          return `rows:${r.rowCount}`;
        } catch (e) {
          return (e as Error).message;
        }
      });
    expect(
      await attempt(
        ids.dave,
        `INSERT INTO cowork_session_messages (tenant_id, session_id, sequence, author_id, client_message_id, body, content_digest)
         VALUES ($1, $2, 99, $3, gen_random_uuid(), 'x', 'sha256:' || repeat('a', 64))`,
        [tenant, ids.commerce, ids.dave],
      ),
    ).toMatch(/row-level security/);
    expect(
      await attempt(
        ids.dave,
        `INSERT INTO cowork_session_deletions (tenant_id, session_id, deleted_by) VALUES ($1, $2, $3)`,
        [tenant, ids.commerce, ids.dave],
      ),
    ).toMatch(/owner of a visible session/);
    expect(
      await attempt(ids.dave, `UPDATE cowork_sessions SET revision = 0 WHERE id = $1`, [
        ids.commerce,
      ]),
    ).toBe('rows:0');
    expect(await attempt(ids.alice, `UPDATE cowork_session_messages SET body = 'edited'`)).toMatch(
      /permission denied|append-only/,
    );
    expect(await attempt(ids.alice, `SELECT * FROM cowork_session_holds`)).toMatch(
      /permission denied/,
    );
  });
});
