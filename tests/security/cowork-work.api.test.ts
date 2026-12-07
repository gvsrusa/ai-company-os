import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, CoworkWorkPage, InvitationCreated, Task } from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 03 security negatives: the company work inbox and the records it links to are read only
 * by active members of the owning tenant, with their real tokens and real RLS. Runs are queued on a
 * task queue nobody polls (a real queued run; nothing is faked).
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
const url = (company: string, q: Record<string, string> = {}) =>
  `/v1/companies/${company}/cowork/work?${new URLSearchParams(q)}`;
const suspend = (user: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    user,
    tenant,
    state,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: `cowork-sec-idle-${randomUUID()}` });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'cowork-sec');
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
  for (const title of ['One', 'Two']) {
    const t = Task.parse(
      (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title }, h).expect(201)).body,
    );
    ids[title] = t.id;
  }
  await alice
    .post(
      `/v1/tasks/${ids.One}/transitions`,
      { to: 'ready', reason: 'go' },
      {
        ...h,
        'If-Match': '"1"',
      },
    )
    .expect(200);
  ids.run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${ids.One}/runs`, { agentId: ids.agent }, h).expect(202)).body,
  ).id;
  ids.otherCompany = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id;
  ids.otherProject = (
    await alice
      .post(`/v1/companies/${ids.otherCompany}/projects`, { slug: 'labs', name: 'Labs' }, h)
      .expect(201)
  ).body.id;
  ids.bobTenant = await createTenant(bob, 'cowork-sec-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob
      .post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'other-co', name: 'O' })
      .expect(201)
  ).body.id;
  ids.bobProject = (
    await bob
      .post(`/v1/companies/${ids.bobCompany}/projects`, { slug: 'bob-work', name: 'Bob work' }, bh)
      .expect(201)
  ).body.id;
  await bob.post(`/v1/projects/${ids.bobProject}/tasks`, { title: 'Bob task' }, bh).expect(201);
  await bob.post(`/v1/projects/${ids.bobProject}/tasks`, { title: 'Bob task 2' }, bh).expect(201);
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('cowork work inbox isolation', () => {
  it('is not disclosed to another tenant, an anonymous caller or an unknown company', async () => {
    await bob.get(url(p.company), bh).expect(404);
    await bob.get(url(p.company), h).expect(404);
    await alice.get(url(ids.bobCompany), h).expect(404);
    await alice.get(url(randomUUID()), h).expect(404);
    await api.anon.get(url(p.company), h).expect(401);
    // Known foreign task and run ids stay hidden from the other tenant.
    await bob.get(`/v1/tasks/${ids.One}`, bh).expect(404);
    await bob.get(`/v1/agent-runs/${ids.run}`, bh).expect(404);
    await bob.get(`/v1/agent-runs/${ids.run}/events?after=-1`, bh).expect(404);
  });

  it('refuses a mismatched company/project pair and a foreign cursor', async () => {
    await alice.get(url(p.company, { project: ids.otherProject }), h).expect(404);
    await alice.get(url(ids.otherCompany, { project: p.commerceProject }), h).expect(404);
    await alice.get(url(p.company, { project: ids.bobProject }), h).expect(404);
    const foreign = CoworkWorkPage.parse(
      (await bob.get(url(ids.bobCompany, { limit: '1' }), bh).expect(200)).body,
    ).nextCursor!;
    expect(foreign).toBeTruthy();
    const r = await alice.get(url(p.company, { limit: '1', cursor: foreign }), h).expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('lets an auditor read the inbox but not act on what it lists', async () => {
    const page = CoworkWorkPage.parse((await carol.get(url(p.company), h).expect(200)).body);
    expect(page.items.map((i) => i.task.id).sort()).toEqual([ids.One, ids.Two].sort());
    const r = await carol
      .post(
        `/v1/tasks/${ids.Two}/transitions`,
        { to: 'ready', reason: 'no' },
        {
          ...h,
          'If-Match': '"1"',
        },
      )
      .expect(403);
    expect(r.body.code).toBeTruthy();
  });

  it('denies a suspended member, including between the list and the detail', async () => {
    const page = CoworkWorkPage.parse((await dave.get(url(p.company), h).expect(200)).body);
    const listed = page.items.find((i) => i.latestRun)!;
    expect(listed.latestRun!.id).toBe(ids.run);
    await suspend(ids.dave, 'suspended');
    try {
      await dave.get(url(p.company), h).expect(404);
      await dave.get(`/v1/tasks/${listed.task.id}`, h).expect(404);
      await dave.get(`/v1/agent-runs/${listed.latestRun!.id}`, h).expect(404);
    } finally {
      await suspend(ids.dave, 'active');
    }
    await dave.get(`/v1/tasks/${listed.task.id}`, h).expect(200);
  });
});
