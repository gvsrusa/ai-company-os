import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  Agent,
  Department,
  InvitationCreated,
  MemberList,
  Objective,
  ObjectiveDetail,
  Project,
  Task,
  TaskDependency,
  TaskDetail,
  TaskTransitionResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Organization structure, objectives, generic task dependencies and task provenance
 * (PRD ORG-002, ORG-003, WORK-002). Real Keycloak users, real PostgreSQL, RLS untouched.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let nativeDave: ApiClient;
let nativeAlice: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of a different tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids = {} as Record<
  'alice' | 'carol' | 'dave' | 'bob' | 'bobTenant' | 'bobCompany' | 'bobProject' | 'bobTask',
  string
> &
  Record<'bobDept' | 'bobAgent' | 'bobObjective', string>;

const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const task = async (title: string, by: ApiClient = dave, project = p.commerceProject) =>
  Task.parse((await by.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);
const detail = async (id: string) => {
  const path = `/v1/tasks/${id}`;
  const [migrated, original] = await Promise.all(
    [nativeAlice, alice].map((api) => api.get(path, h).expect(200)),
  );
  expect(migrated.headers.etag).toBe(original.headers.etag);
  expect(migrated.body).toEqual(original.body);
  return TaskDetail.parse(migrated.body);
};
/** Arrange: drive a task to in_review the way a finished run would (superuser, legal transitions). */
const toReview = async (id: string) => {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [id, s]);
};

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  native = await startNative(db.runtimeUrl);
  nativeAlice = client(native.publicUrl, 'alice@alpha.test');
  nativeDave = client(native.publicUrl, 'dave@alpha.test');
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'work-tenant');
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
  ids.carol = await me(carol);
  ids.dave = await me(dave);
  ids.bob = await me(bob);

  // A second tenant owned by bob, with one of everything, for cross-tenant probes.
  ids.bobTenant = await createTenant(bob, 'work-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob.post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'other', name: 'O' })
  ).body.id;
  ids.bobProject = (
    await bob.post(
      `/v1/companies/${ids.bobCompany}/projects`,
      { slug: 'ops-project', name: 'OP' },
      bh,
    )
  ).body.id;
  ids.bobTask = (
    await bob.post(`/v1/projects/${ids.bobProject}/tasks`, { title: 'Theirs' }, bh)
  ).body.id;
  ids.bobDept = (
    await bob.post(`/v1/companies/${ids.bobCompany}/departments`, { slug: 'ops', name: 'Ops' }, bh)
  ).body.id;
  ids.bobAgent = (
    await bob.post(
      `/v1/companies/${ids.bobCompany}/agents`,
      {
        slug: 'theirs',
        name: 'T',
        roleTitle: 'T',
        instructions: 'x',
        modelRoute: 'ollama:qwen3:4b',
      },
      bh,
    )
  ).body.id;
  ids.bobObjective = (
    await bob.post(`/v1/companies/${ids.bobCompany}/objectives`, { title: 'Theirs' }, bh)
  ).body.id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('departments: hierarchy and managers (ORG-002)', () => {
  let eng: ReturnType<typeof Department.parse>;
  let platform: ReturnType<typeof Department.parse>;

  it('creates a nested department with a manager and exposes both', async () => {
    eng = Department.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/departments`,
            { slug: 'engineering', name: 'Engineering', managerUserId: ids.alice },
            h,
          )
          .expect(201)
      ).body,
    );
    platform = Department.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/departments`,
            { slug: 'platform', name: 'Platform', parentDepartmentId: eng.id },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(eng).toMatchObject({ parentDepartmentId: null, managerUserId: ids.alice, version: 1 });
    expect(platform).toMatchObject({ parentDepartmentId: eng.id, managerUserId: null });
  });

  it('rejects a hierarchy cycle and a self-parent with 409', async () => {
    const r = await alice
      .patch(`/v1/departments/${eng.id}`, { parentDepartmentId: platform.id }, ifm(eng.version))
      .expect(409);
    expect(r.body.detail).toMatch(/cycle/i);
    await alice
      .patch(`/v1/departments/${eng.id}`, { parentDepartmentId: eng.id }, ifm(eng.version))
      .expect(409);
  });

  it('requires the manager to be an active member of the tenant', async () => {
    const r = await alice
      .patch(`/v1/departments/${platform.id}`, { managerUserId: ids.bob }, ifm(platform.version))
      .expect(400);
    expect(r.body.errors[0].path).toBe('managerUserId');
    const ok = Department.parse(
      (
        await alice
          .patch(
            `/v1/departments/${platform.id}`,
            { managerUserId: ids.dave, name: 'Platform Eng' },
            ifm(platform.version),
          )
          .expect(200)
      ).body,
    );
    expect(ok).toMatchObject({ managerUserId: ids.dave, name: 'Platform Eng', version: 2 });
    platform = ok;
  });

  it('enforces If-Match, roles and tenant scope on PATCH', async () => {
    await alice.patch(`/v1/departments/${platform.id}`, { name: 'X' }, h).expect(428);
    await alice.patch(`/v1/departments/${platform.id}`, { name: 'X' }, ifm(1)).expect(412);
    await carol
      .patch(`/v1/departments/${platform.id}`, { name: 'X' }, ifm(platform.version))
      .expect(403);
    // Member may maintain the org chart like the rest of the catalog.
    await dave.get(`/v1/companies/${p.company}/departments`, h).expect(200);
    // A parent from another tenant is not visible.
    await alice
      .patch(
        `/v1/departments/${platform.id}`,
        { parentDepartmentId: ids.bobDept },
        ifm(platform.version),
      )
      .expect(404);
    const list = (await carol.get(`/v1/companies/${p.company}/departments`, h).expect(200)).body;
    expect(list.items.map((d: { slug: string }) => d.slug).sort()).toEqual([
      'engineering',
      'platform',
    ]);
  });
});

describe('agents: department, reporting line, lifecycle (ORG-002, RUN-001)', () => {
  let lead: ReturnType<typeof Agent.parse>;
  let dev: ReturnType<typeof Agent.parse>;
  let dept: string;
  const make = async (slug: string) => {
    const path = `/v1/companies/${p.company}/agents`;
    const body = {
      slug,
      name: slug,
      roleTitle: 'Engineer',
      instructions: 'Do the work.',
      modelRoute: 'ollama:qwen3:4b',
    };
    const headers = { ...h, 'Idempotency-Key': randomUUID() };
    const created = await nativeAlice.post(path, body, headers).expect(201);
    expect((await alice.post(path, body, headers).expect(201)).body).toEqual(created.body);
    return Agent.parse(created.body);
  };

  beforeAll(async () => {
    lead = await make('lead-agent');
    dev = await make('dev-agent');
    dept = (await alice.get(`/v1/companies/${p.company}/departments`, h)).body.items[0].id;
  });

  it('owner updates an agent; each update bumps the version and digest', async () => {
    const r = Agent.parse(
      (
        await nativeAlice
          .patch(
            `/v1/agents/${dev.id}`,
            {
              departmentId: dept,
              reportsToAgentId: lead.id,
              instructions: 'Do the work carefully.',
              allowedTools: ['catalog_search'],
            },
            ifm(dev.version),
          )
          .expect(200)
      ).body,
    );
    expect(r).toMatchObject({ departmentId: dept, reportsToAgentId: lead.id, version: 2 });
    expect(r.instructionsDigest).not.toBe(dev.instructionsDigest);
    dev = r;
  });

  it('runs record the agent version they used', async () => {
    const t = await task('Run with updated agent');
    const ready = (
      await alice
        .post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version))
        .expect(200)
    ).body;
    expect(ready.state).toBe('ready');
    const run = (await alice.post(`/v1/tasks/${t.id}/runs`, { agentId: dev.id }, h).expect(202))
      .body;
    expect(run.agentVersion).toBe(dev.version);
  });

  it('rejects reporting cycles, foreign agents and departments', async () => {
    await nativeAlice
      .patch(`/v1/agents/${lead.id}`, { reportsToAgentId: dev.id }, ifm(lead.version))
      .expect(409);
    await nativeAlice
      .patch(`/v1/agents/${lead.id}`, { reportsToAgentId: lead.id }, ifm(lead.version))
      .expect(409);
    await nativeAlice
      .patch(`/v1/agents/${lead.id}`, { reportsToAgentId: ids.bobAgent }, ifm(lead.version))
      .expect(404);
    await nativeAlice
      .patch(`/v1/agents/${lead.id}`, { departmentId: ids.bobDept }, ifm(lead.version))
      .expect(404);
  });

  it('only owners/admins manage agents; If-Match is required', async () => {
    await dave.patch(`/v1/agents/${dev.id}`, { name: 'x' }, ifm(dev.version)).expect(403);
    await carol.patch(`/v1/agents/${dev.id}`, { name: 'x' }, ifm(dev.version)).expect(403);
    await nativeAlice.patch(`/v1/agents/${dev.id}`, { name: 'x' }, h).expect(428);
    await nativeAlice.patch(`/v1/agents/${dev.id}`, { name: 'x' }, ifm(1)).expect(412);
    await nativeAlice
      .patch(`/v1/agents/${dev.id}`, { slug: 'renamed' }, ifm(dev.version))
      .expect(400);
  });

  it('retirement is terminal', async () => {
    const paused = Agent.parse(
      (
        await nativeAlice
          .patch(`/v1/agents/${lead.id}`, { status: 'paused' }, ifm(lead.version))
          .expect(200)
      ).body,
    );
    const retired = Agent.parse(
      (
        await nativeAlice
          .patch(`/v1/agents/${lead.id}`, { status: 'retired' }, ifm(paused.version))
          .expect(200)
      ).body,
    );
    expect(retired.status).toBe('retired');
    const r = await nativeAlice
      .patch(`/v1/agents/${lead.id}`, { status: 'active' }, ifm(retired.version))
      .expect(409);
    expect(r.body.detail).toMatch(/retired/);
  });
});

describe('objectives (ORG-003)', () => {
  let o: ReturnType<typeof Objective.parse>;

  it('a member creates an objective; the auditor reads but cannot write', async () => {
    o = Objective.parse(
      (
        await nativeDave
          .post(
            `/v1/companies/${p.company}/objectives`,
            { title: 'Launch analytics', description: 'Ship v1', targetDate: '2027-03-31' },
            { ...h, 'Idempotency-Key': 'objective-create-1' },
          )
          .expect(201)
      ).body,
    );
    expect(o).toMatchObject({
      companyId: p.company,
      status: 'proposed',
      ownerUserId: ids.dave,
      targetDate: '2027-03-31',
      version: 1,
    });
    const replay = await dave
      .post(
        `/v1/companies/${p.company}/objectives`,
        { title: 'Launch analytics', description: 'Ship v1', targetDate: '2027-03-31' },
        { ...h, 'Idempotency-Key': 'objective-create-1' },
      )
      .expect(201);
    expect(replay.body).toEqual(o);
    await carol.post(`/v1/companies/${p.company}/objectives`, { title: 'No' }, h).expect(403);
    const list = (await carol.get(`/v1/companies/${p.company}/objectives`, h).expect(200)).body;
    const nativeList = await nativeDave.get(`/v1/companies/${p.company}/objectives`, h).expect(200);
    expect(nativeList.body).toEqual(list);
    await nativeDave.get(`/v1/objectives/${ids.bobObjective}`, h).expect(404);
    expect(list.items.map((x: { id: string }) => x.id)).toEqual([o.id]);
  });

  it('updates with If-Match and enforces status transitions and owner membership', async () => {
    const route = `/v1/objectives/${o.id}`;
    for (const invalid of [
      {},
      { unexpected: 1 },
      { targetDate: '2027-02-29' },
      { title: ' ', ownerUserId: 'bad' },
    ]) {
      const [a, b] = await Promise.all([
        dave.patch(route, invalid, ifm(o.version)),
        nativeDave.patch(route, invalid, ifm(o.version)),
      ]);
      expect(b.status).toBe(a.status);
      expect(b.body.errors).toEqual(a.body.errors);
    }
    await nativeDave.patch(route, { status: 'active' }, h).expect(428);
    await dave.patch(`/v1/objectives/${o.id}`, { status: 'active' }, ifm(9)).expect(412);
    await carol.patch(`/v1/objectives/${o.id}`, { status: 'active' }, ifm(o.version)).expect(403);
    const bad = await nativeDave
      .patch(`/v1/objectives/${o.id}`, { ownerUserId: ids.bob }, ifm(o.version))
      .expect(400);
    expect(bad.body.errors[0].path).toBe('ownerUserId');
    o = Objective.parse(
      (
        await nativeDave
          .patch(
            `/v1/objectives/${o.id}`,
            { status: 'active', ownerUserId: ids.alice },
            ifm(o.version),
          )
          .expect(200)
      ).body,
    );
    expect(o).toMatchObject({ status: 'active', ownerUserId: ids.alice, version: 2 });
    await dave.patch(`/v1/objectives/${o.id}`, { status: 'proposed' }, ifm(o.version)).expect(409);
  });

  it('links projects at create and update and reports task counts by state', async () => {
    const created = Project.parse(
      (
        await dave
          .post(
            `/v1/companies/${p.company}/projects`,
            { slug: 'insights-v1', name: 'Insights v1', objectiveId: o.id },
            h,
          )
          .expect(201)
      ).body,
    );
    expect(created.objectiveId).toBe(o.id);
    const commerce = Project.parse(
      (await dave.get(`/v1/projects/${p.analyticsProject}`, h).expect(200)).body,
    );
    const linked = Project.parse(
      (
        await dave
          .patch(`/v1/projects/${p.analyticsProject}`, { objectiveId: o.id }, ifm(commerce.version))
          .expect(200)
      ).body,
    );
    expect(linked).toMatchObject({ objectiveId: o.id, version: commerce.version + 1 });
    await carol
      .patch(`/v1/projects/${p.analyticsProject}`, { objectiveId: null }, ifm(linked.version))
      .expect(403);
    await dave
      .patch(
        `/v1/projects/${p.analyticsProject}`,
        { objectiveId: ids.bobObjective },
        ifm(linked.version),
      )
      .expect(404);
    // Same tenant, another company: the composite (tenant, company, objective) key refuses it.
    const sibling = (
      await alice
        .post(`/v1/tenants/${h['X-Tenant-Id']}/companies`, { slug: 'sibling', name: 'Sibling' })
        .expect(201)
    ).body.id as string;
    const siblingObjective = (
      await alice.post(`/v1/companies/${sibling}/objectives`, { title: 'Not yours' }, h).expect(201)
    ).body.id as string;
    await dave
      .patch(
        `/v1/projects/${p.analyticsProject}`,
        { objectiveId: siblingObjective },
        ifm(linked.version),
      )
      .expect(404);
    await task('Analytics task 1', dave, p.analyticsProject);
    await task('Analytics task 2', dave, p.analyticsProject);
    const rust = await nativeDave.get(`/v1/objectives/${o.id}`, h).expect(200);
    const original = await carol.get(`/v1/objectives/${o.id}`, h).expect(200);
    expect(rust.text).toBe(original.text);
    expect(rust.headers.etag).toBe(original.headers.etag);
    await nativeDave
      .get(`/v1/objectives/${o.id}`, { ...h, 'If-None-Match': original.headers.etag })
      .expect(304);
    const d = ObjectiveDetail.parse(rust.body);
    expect(d.objective.id).toBe(o.id);
    const byId = Object.fromEntries(d.projects.map((x) => [x.id, x]));
    expect(byId[created.id]?.taskCounts).toEqual({});
    expect(byId[p.analyticsProject]?.taskCounts).toEqual({ proposed: 2 });
  });
});

describe('generic task dependencies (ORG-003)', () => {
  let a: ReturnType<typeof Task.parse>;
  let b: ReturnType<typeof Task.parse>;
  let c: ReturnType<typeof Task.parse>;
  const dep = (from: string, to: string, by: ApiClient = dave, headers = h) =>
    by.post(`/v1/tasks/${from}/dependencies`, { dependsOnTaskId: to, reason: 'needs it' }, headers);

  beforeAll(async () => {
    a = await task('Design schema');
    b = await task('Build API');
    c = await task('Write docs');
  });

  it('adds a dependency and shows dependsOn/blocks with states', async () => {
    const d = TaskDependency.parse(
      (await dep(b.id, a.id).set('Idempotency-Key', 'dep-b-a-0001').expect(201)).body,
    );
    expect(d).toMatchObject({ taskId: b.id, dependsOnTaskId: a.id, reason: 'needs it' });
    // Idempotent replay returns the same result.
    await dep(b.id, a.id).set('Idempotency-Key', 'dep-b-a-0001').expect(201);
    await dep(b.id, a.id).expect(409);
    const bd = await detail(b.id);
    expect(bd.dependsOn).toEqual([
      { taskId: a.id, title: 'Design schema', state: 'proposed', reason: 'needs it' },
    ]);
    expect((await detail(a.id)).blocks).toEqual([
      { taskId: b.id, title: 'Build API', state: 'proposed', reason: 'needs it' },
    ]);
  });

  it('rejects self-dependencies and cycles with 409', async () => {
    await dep(a.id, a.id).expect(409);
    expect((await dep(a.id, b.id).expect(409)).body.detail).toMatch(/cycle/i);
    await dep(c.id, b.id).expect(201);
    expect((await dep(a.id, c.id).expect(409)).body.detail).toMatch(/cycle/i);
  });

  it('a task with an unaccepted dependency cannot become ready or run', async () => {
    const r = await alice
      .post(`/v1/tasks/${b.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(b.version))
      .expect(409);
    expect(r.body.detail).toContain('Design schema');
    // A dependency added after the task became ready still blocks the run.
    const late = await task('Late blocked');
    const ready = (
      await alice
        .post(`/v1/tasks/${late.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(late.version))
        .expect(200)
    ).body;
    await dep(late.id, a.id).expect(201);
    const agent = (await alice.get(`/v1/companies/${p.company}/agents`, h)).body.items.find(
      (x: { status: string }) => x.status === 'active',
    );
    const run = await alice.post(`/v1/tasks/${late.id}/runs`, { agentId: agent.id }, h).expect(409);
    expect(run.body.detail).toContain('Design schema');
    expect(ready.state).toBe('ready');
  });

  it('removes a dependency; roles and tenant scope apply', async () => {
    await carol.delete(`/v1/tasks/${c.id}/dependencies/${b.id}`, h).expect(403);
    await dep(c.id, a.id, carol).expect(403);
    await dave.delete(`/v1/tasks/${c.id}/dependencies/${b.id}`, h).expect(204);
    await dave.delete(`/v1/tasks/${c.id}/dependencies/${b.id}`, h).expect(404);
    await dep(a.id, ids.bobTask).expect(404);
    expect((await detail(c.id)).dependsOn).toEqual([]);
  });

  describe('provenance and reviewer-only acceptance (WORK-002)', () => {
    it('API-created tasks are human-sourced and carry an optional reviewer', async () => {
      expect(a).toMatchObject({ source: 'human', sourceRef: null, reviewerUserId: null });
      const t = Task.parse(
        (
          await nativeDave
            .post(
              `/v1/projects/${p.commerceProject}/tasks`,
              { title: 'Reviewed at birth', reviewerUserId: ids.alice },
              h,
            )
            .expect(201)
        ).body,
      );
      expect(t.reviewerUserId).toBe(ids.alice);
      // A member cannot swap themselves in for the named reviewer (then accept their own way).
      const swap = await nativeDave
        .patch(`/v1/tasks/${t.id}`, { reviewerUserId: ids.dave }, ifm(t.version))
        .expect(403);
      expect(swap.body.detail).toMatch(/reviewer/);
      const bad = await nativeDave
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          { title: 'Outsider reviewer', reviewerUserId: ids.bob },
          h,
        )
        .expect(400);
      expect(bad.body.errors[0].path).toBe('reviewerUserId');
    });

    it('sets a reviewer by PATCH; only that reviewer may accept', async () => {
      await nativeDave
        .patch(`/v1/tasks/${a.id}`, { reviewerUserId: ids.bob }, ifm(a.version))
        .expect(400);
      await carol
        .patch(`/v1/tasks/${a.id}`, { reviewerUserId: ids.dave }, ifm(a.version))
        .expect(403);
      const withReviewer = Task.parse(
        (
          await nativeAlice
            .patch(`/v1/tasks/${a.id}`, { reviewerUserId: ids.dave }, ifm(a.version))
            .expect(200)
        ).body,
      );
      expect(withReviewer).toMatchObject({ reviewerUserId: ids.dave, version: a.version + 1 });
      await toReview(a.id);
      const inReview = await detail(a.id);
      expect(inReview.outcome).toMatchObject({ status: 'awaiting_review' });
      const denied = await alice
        .post(
          `/v1/tasks/${a.id}/transitions`,
          { to: 'accepted', reason: 'looks fine' },
          ifm(inReview.task.version),
        )
        .expect(403);
      expect(denied.body.detail).toMatch(/reviewer/i);
      const accepted = TaskTransitionResult.parse(
        (
          await dave
            .post(
              `/v1/tasks/${a.id}/transitions`,
              { to: 'accepted', reason: 'schema reviewed' },
              ifm(inReview.task.version),
            )
            .expect(200)
        ).body,
      );
      expect(accepted.state).toBe('accepted');
      // b (proposed) is now unblocked; "late" (ready) is unblocked too. Nothing moved by itself.
      expect(accepted.unblockedDependents.map((x) => x.title).sort()).toEqual([
        'Build API',
        'Late blocked',
      ]);
      expect((await detail(b.id)).task.state).toBe('proposed');
      const done = await detail(a.id);
      expect(done.outcome).toMatchObject({
        status: 'accepted',
        decidedBy: ids.dave,
        reason: 'schema reviewed',
        evidenceCount: 0,
      });
      // A human moves the dependent on.
      await alice
        .post(`/v1/tasks/${b.id}/transitions`, { to: 'ready', reason: 'unblocked' }, ifm(b.version))
        .expect(200);
      // Closed work no longer waits on anything, and is no longer editable.
      expect((await dep(a.id, c.id).expect(409)).body.detail).toMatch(/accepted/);
      await nativeAlice
        .patch(`/v1/tasks/${a.id}`, { title: 'Renamed' }, ifm(done.task.version))
        .expect(409);
    });
  });
});

describe('rulings: withdrawn dependencies, reviewer self-assignment, If-Match on tasks', () => {
  const dep = (from: string, on: string) =>
    dave
      .post(`/v1/tasks/${from}/dependencies`, { dependsOnTaskId: on, reason: 'needs it' }, h)
      .expect(201);
  const ready = (t: { id: string; version: number }) =>
    alice.post(`/v1/tasks/${t.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(t.version));

  it('a cancelled dependency no longer blocks its dependent; a failed one still does', async () => {
    const withdrawn = await task('Withdrawn prerequisite');
    const failed = await task('Failed prerequisite');
    const x = await task('Waits on withdrawn work');
    const y = await task('Waits on failed work');
    await dep(x.id, withdrawn.id);
    await dep(y.id, failed.id);
    await alice
      .post(
        `/v1/tasks/${withdrawn.id}/transitions`,
        { to: 'cancelled', reason: 'no longer needed' },
        ifm(withdrawn.version),
      )
      .expect(200);
    // Arrange: the prerequisite's run failed (legal path ready → running → failed).
    for (const s of ['ready', 'running', 'failed'])
      await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [failed.id, s]);
    expect((await ready(x).expect(200)).body.state).toBe('ready');
    const r = await ready(y).expect(409);
    expect(r.body.detail).toContain('Failed prerequisite');
  });

  it('only an owner or admin may name themselves reviewer (separation of duties)', async () => {
    const self = await nativeDave
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Review my own work', reviewerUserId: ids.dave },
        h,
      )
      .expect(403);
    expect(self.body.detail).toMatch(/reviewer/i);
    const t = await task('Needs a reviewer');
    await nativeDave
      .patch(`/v1/tasks/${t.id}`, { reviewerUserId: ids.dave }, ifm(t.version))
      .expect(403);
    const own = Task.parse(
      (
        await nativeAlice
          .patch(`/v1/tasks/${t.id}`, { reviewerUserId: ids.alice }, ifm(t.version))
          .expect(200)
      ).body,
    );
    expect(own.reviewerUserId).toBe(ids.alice);
    await nativeAlice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title: 'Owner reviews', reviewerUserId: ids.alice },
        h,
      )
      .expect(201);
    // Naming someone else stays open to members.
    const other = await task('Reviewed by the owner');
    await nativeDave
      .patch(`/v1/tasks/${other.id}`, { reviewerUserId: ids.alice }, ifm(other.version))
      .expect(200);
  });

  it('PATCH /v1/tasks/:id requires a current If-Match (428, 412)', async () => {
    const t = await task('Versioned edit');
    await nativeDave.patch(`/v1/tasks/${t.id}`, { title: 'x' }, h).expect(428);
    await nativeDave.patch(`/v1/tasks/${t.id}`, { title: 'x' }, ifm(t.version + 1)).expect(412);
    await nativeDave.patch(`/v1/tasks/${t.id}`, { title: 'Edited' }, ifm(t.version)).expect(200);
    // The version the caller loaded is now stale.
    await nativeDave.patch(`/v1/tasks/${t.id}`, { title: 'Again' }, ifm(t.version)).expect(412);
  });
});

describe('member directory (ORG-001)', () => {
  it('lists the tenant’s members with display names to any active member', async () => {
    const tenant = h['X-Tenant-Id']!;
    for (const who of [alice, carol, dave]) {
      const list = MemberList.parse(
        (await who.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
      );
      expect(Object.fromEntries(list.items.map((m) => [m.userId, m.role]))).toEqual({
        [ids.alice]: 'owner',
        [ids.carol]: 'auditor',
        [ids.dave]: 'member',
      });
      expect(list.items.every((m) => m.state === 'active' && m.displayName.length > 0)).toBe(true);
    }
    const mine = (await alice.get('/v1/me').expect(200)).body.displayName;
    const list = MemberList.parse(
      (await dave.get(`/v1/tenants/${tenant}/members`).expect(200)).body,
    );
    expect(list.items.find((m) => m.userId === ids.alice)?.displayName).toBe(mine);
  });

  it('another tenant’s directory is not disclosed', async () => {
    await bob.get(`/v1/tenants/${h['X-Tenant-Id']}/members`).expect(404);
    await alice.get(`/v1/tenants/${ids.bobTenant}/members`).expect(404);
    const theirs = MemberList.parse(
      (await bob.get(`/v1/tenants/${ids.bobTenant}/members`).expect(200)).body,
    );
    expect(theirs.items.map((m) => m.userId)).toEqual([ids.bob]);
  });
});

const probe: Record<string, string> = {};
const idsFor = () => probe as Record<'dept' | 'agent' | 'objective' | 'task' | 'task2', string>;

describe('cross-tenant probes return 404 on every new route', () => {
  beforeAll(async () => {
    probe.dept = (await alice.get(`/v1/companies/${p.company}/departments`, h)).body.items[0].id;
    probe.agent = (await alice.get(`/v1/companies/${p.company}/agents`, h)).body.items[0].id;
    probe.objective = (
      await alice.get(`/v1/companies/${p.company}/objectives`, h)
    ).body.items[0].id;
    const tasks = (await alice.get(`/v1/projects/${p.commerceProject}/tasks`, h)).body.items;
    probe.task = tasks[0].id;
    probe.task2 = tasks[1].id;
  });

  type Probe = readonly [
    string,
    'get' | 'post' | 'patch' | 'delete',
    () => string,
    () => object | undefined,
  ];
  const none = () => undefined;
  it.each<Probe>([
    ['PATCH department', 'patch', () => `/v1/departments/${idsFor().dept}`, () => ({ name: 'x' })],
    ['PATCH agent', 'patch', () => `/v1/agents/${idsFor().agent}`, () => ({ name: 'x' })],
    [
      'POST objective',
      'post',
      () => `/v1/companies/${p.company}/objectives`,
      () => ({ title: 'x' }),
    ],
    ['GET objectives', 'get', () => `/v1/companies/${p.company}/objectives`, none],
    ['GET objective', 'get', () => `/v1/objectives/${idsFor().objective}`, none],
    [
      'PATCH objective',
      'patch',
      () => `/v1/objectives/${idsFor().objective}`,
      () => ({ title: 'x' }),
    ],
    [
      'PATCH project',
      'patch',
      () => `/v1/projects/${p.commerceProject}`,
      () => ({ objectiveId: null }),
    ],
    ['PATCH task', 'patch', () => `/v1/tasks/${idsFor().task}`, () => ({ reviewerUserId: null })],
    [
      'POST dependency (their task on ours)',
      'post',
      () => `/v1/tasks/${idsFor().task}/dependencies`,
      () => ({ dependsOnTaskId: ids.bobTask, reason: 'x' }),
    ],
    [
      'POST dependency (our task on theirs)',
      'post',
      () => `/v1/tasks/${ids.bobTask}/dependencies`,
      () => ({ dependsOnTaskId: idsFor().task, reason: 'x' }),
    ],
    [
      'DELETE dependency',
      'delete',
      () => `/v1/tasks/${idsFor().task}/dependencies/${idsFor().task2}`,
      none,
    ],
  ])('%s', async (_label, method, path, body) => {
    const call = (c: ApiClient) => {
      const headers = ifm(1, bh);
      if (method === 'get') return c.get(path(), headers);
      if (method === 'delete') return c.delete(path(), headers);
      return c[method](path(), body(), headers);
    };
    // Bob, an owner in his own tenant, cannot reach tenant A's records through his tenant.
    await call(bob).expect(404);
    // Alice is not a member of Bob's tenant: same 404, no existence oracle.
    await call(alice).expect(404);
  });
});
