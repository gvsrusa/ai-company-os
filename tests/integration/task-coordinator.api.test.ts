import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, Task, TaskCoordinator, TaskDetail, TaskPage } from '@aicos/contracts';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0192: a task's coordinator, the person who agreed to move it forward. An append-only
 * assignment history apart from the task: taking or handing off compares the coordination
 * revision, never the task's version, so a pending run authorization stays usable, and it grants
 * no review or execution authority. Racing claims, a stale hand-off, suspended, auditor and
 * foreign-tenant recipients, a read-only caller, another tenant, closed and historical tasks,
 * and the Active view's Mine / Unclaimed filters with their filter-bound cursors. Real
 * PostgreSQL with RLS and Keycloak.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant only
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number | string) => ({ ...h, 'If-Match': `"${v}"` });
function rust(who: ApiClient) {
  const user =
    who === dave
      ? 'dave@alpha.test'
      : who === carol
        ? 'carol@alpha.test'
        : who === bob
          ? 'bob@beta.test'
          : 'alice@alpha.test';
  return client(native.publicUrl, user);
}
const read = async (taskId: string, who = alice) => {
  const path = `/v1/tasks/${taskId}/coordinator`;
  const [firstApiResponse, response] = await Promise.all([
    who.get(path, h).expect(200),
    rust(who).get(path, h).expect(200),
  ]);
  expect(response.body).toEqual(firstApiResponse.body);
  expect(response.headers.etag).toBe(firstApiResponse.headers.etag);
  return TaskCoordinator.parse(response.body);
};
const assign = (taskId: string, coordinatorId: string, v: number, who = alice) =>
  rust(who).put(`/v1/tasks/${taskId}/coordinator`, { coordinatorId }, ifm(v));
const page = async (q: string, who = alice) => {
  const path = `/v1/projects/${ids.project}/tasks?${q}`;
  const [firstApiResponse, native] = await Promise.all(
    [who, rust(who)].map((s) => s.get(path, h).expect(200)),
  );
  expect(native.body).toEqual(firstApiResponse.body);
  return TaskPage.parse(native.body);
};
async function all(q: string, who = alice) {
  const out: string[] = [];
  let cursor: string | null = null;
  do {
    const p = await page(`${q}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, who);
    out.push(...p.items.map((t) => t.id));
    cursor = p.nextCursor;
  } while (cursor);
  return out;
}
async function task(title: string) {
  return Task.parse(
    (await alice.post(`/v1/projects/${ids.project}/tasks`, { title }, h).expect(201)).body,
  ).id;
}
const sideEffects = async () =>
  (
    await db.su.query(
      `SELECT (SELECT count(*)::int FROM agent_runs WHERE tenant_id = $1) AS runs,
              (SELECT string_agg(id || ':' || state || ':' || task_version, ',' ORDER BY id) FROM task_run_intents WHERE tenant_id = $1) AS intents,
              (SELECT count(*)::int FROM pool_jobs WHERE tenant_id = $1) AS jobs,
              (SELECT string_agg(id || ':' || version || ':' || state || ':' || coalesce(reviewer_user_id::text, '-') || ':' || coalesce(assignee_agent_id::text, '-'), ',' ORDER BY id) FROM tasks WHERE tenant_id = $1) AS tasks`,
      [tenant],
    )
  ).rows[0];
const suspend = (userId: string, state: 'suspended' | 'active') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE user_id = $1 AND tenant_id = $2`, [
    userId,
    tenant,
    state,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  native = await startNative(db.runtimeUrl);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'coordinator');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'coordinator-other') };
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [k, who] of [
    ['alice', alice],
    ['dave', dave],
    ['carol', carol],
    ['bob', bob],
  ] as const)
    ids[k] = (await who.get('/v1/me').expect(200)).body.id as string;
  ids.company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  ids.project = (
    await alice
      .post(`/v1/companies/${ids.company}/projects`, { slug: 'web', name: 'Web' }, h)
      .expect(201)
  ).body.id as string;
  ids.agent = (
    await alice
      .post(
        `/v1/companies/${ids.company}/agents`,
        {
          slug: 'sam',
          name: 'Sam',
          roleTitle: 'Engineer',
          instructions: 'Do the work. /no_think',
          allowedTools: ['task_details'],
          modelRoutes: ['ollama:qwen3:4b'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  // A task from before coordination existed: written straight to the table, never claimed.
  ids.old = (
    await db.su.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, state, created_by)
       VALUES ($1, $2, $3, 'An old task', 'ready', $4) RETURNING id`,
      [tenant, ids.company, ids.project, ids.alice],
    )
  ).rows[0]!.id;
  ids.login = await task('Build the login page');
  ids.search = await task('Fix the search box');
  ids.review = await task('Review the copy');
  for (const t of ['A', 'B', 'C']) ids[`p${t}`] = await task(`Paged ${t}`);
  await db.su.query(
    `UPDATE tasks SET state = 'ready', assignee_agent_id = $2 WHERE id = ANY($1::uuid[])`,
    [[ids.login, ids.search], ids.agent],
  );
  // "Review the copy" waits for Alice's review: Dave may not decide it.
  for (const st of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2, reviewer_user_id = $3 WHERE id = $1`, [
      ids.review,
      st,
      ids.alice,
    ]);
  // Alice authorized Sam to start "Fix the search box" (a pending run authorization).
  await db.su.query(
    `INSERT INTO task_run_intents (tenant_id, company_id, task_id, agent_id, task_version, expires_at, created_by)
     SELECT tenant_id, company_id, id, $2, version, now() + interval '1 day', $3 FROM tasks WHERE id = $1`,
    [ids.search, ids.agent, ids.alice],
  );
  const other = (
    await bob
      .post(`/v1/tenants/${bh['X-Tenant-Id']}/companies`, { slug: 'beta', name: 'Beta' })
      .expect(201)
  ).body.id as string;
  const otherProject = (
    await bob
      .post(`/v1/companies/${other}/projects`, { slug: 'beta', name: 'Beta' }, bh)
      .expect(201)
  ).body.id as string;
  ids.foreignTask = Task.parse(
    (await bob.post(`/v1/projects/${otherProject}/tasks`, { title: 'Theirs' }, bh).expect(201))
      .body,
  ).id;
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('a task coordinator (ADR-0192)', () => {
  it('a historical task is unclaimed: no row, revision 0, listed as Unclaimed', async () => {
    expect(await read(ids.old!)).toMatchObject({
      revision: 0,
      coordinator: null,
      assignedBy: null,
      assignedAt: null,
      history: [],
      open: true,
      changePermitted: true,
      changeLabel: 'Take responsibility',
    });
    const active = await page('view=active&limit=50');
    expect(active.items.find((t) => t.id === ids.old)?.coordinator).toBeNull();
    expect(await all('view=active&coordinator=unclaimed&limit=50')).toContain(ids.old);
    expect(await all('view=active&coordinator=mine&limit=50')).toEqual([]);
    // The candidates are the active owners, admins and members (never the auditor).
    expect((await read(ids.old!)).candidates.map((c) => c.id).sort()).toEqual(
      [ids.alice, ids.dave].sort(),
    );
  });

  it('taking responsibility starts nothing and leaves a pending authorization usable', async () => {
    const before = await sideEffects();
    const r = await assign(ids.search!, ids.alice!, 0).expect(200);
    expect(r.header.etag).toBe('"1"');
    expect(TaskCoordinator.parse(r.body)).toMatchObject({
      revision: 1,
      coordinator: { id: ids.alice, you: true, state: 'active' },
      assignedBy: { id: ids.alice, you: true },
      history: [{ revision: 1, previous: null }],
      changeLabel: 'Hand off',
    });
    // The task (version, state, reviewer, assignee), runs, jobs and the intent are untouched.
    expect(await sideEffects()).toEqual(before);
    const intent = await db.su.query(
      `SELECT i.state, i.task_version = t.version AS current FROM task_run_intents i
         JOIN tasks t ON t.id = i.task_id WHERE i.task_id = $1`,
      [ids.search],
    );
    expect(intent.rows).toEqual([{ state: 'active', current: true }]);
    const d = TaskDetail.parse((await alice.get(`/v1/tasks/${ids.search}`, h).expect(200)).body);
    expect(d.runIntent).toMatchObject({ status: 'active', taskVersion: d.task.version });
    // The audit trail names the actor.
    const audit = await db.su.query(
      `SELECT actor_id, action FROM audit_events WHERE resource_id = $1 AND action LIKE 'task.coordinator%'`,
      [ids.search],
    );
    expect(audit.rows).toEqual([{ actor_id: ids.alice, action: 'task.coordinator_taken' }]);
    // Taking it again is a no-op: nothing recorded.
    expect(
      TaskCoordinator.parse((await assign(ids.search!, ids.alice!, 1).expect(200)).body).revision,
    ).toBe(1);
  });

  it('coordinating a task grants no review permission', async () => {
    const basis = async () =>
      TaskDetail.parse((await dave.get(`/v1/tasks/${ids.review}`, h).expect(200)).body).reviewBasis;
    const before = { basis: await basis(), tasks: (await sideEffects()).tasks };
    const t = await read(ids.review!, dave);
    await assign(ids.review!, ids.dave!, t.revision, dave).expect(200);
    expect(await basis()).toBe(before.basis);
    expect(before.basis).toBeNull();
    const v = TaskDetail.parse((await dave.get(`/v1/tasks/${ids.review}`, h).expect(200)).body).task
      .version;
    const accept = await dave.post(
      `/v1/tasks/${ids.review}/transitions`,
      { to: 'accepted', reason: 'Looks good', noEvidenceCited: true },
      { ...h, 'If-Match': `"${v}"` },
    );
    expect(accept.status).toBe(403);
    expect((await sideEffects()).tasks).toBe(before.tasks);
  });

  it('two simultaneous claims: one winner, the other told who holds it', async () => {
    const [a, d] = await Promise.all([
      assign(ids.login!, ids.alice!, 0),
      dave.put(`/v1/tasks/${ids.login}/coordinator`, { coordinatorId: ids.dave }, ifm(0)),
    ]);
    expect([a.status, d.status].sort()).toEqual([200, 412]);
    const lost = a.status === 412 ? a : d;
    const winner = a.status === 200 ? 'alice' : 'dave';
    expect(lost.body.code).toBe('task_coordinator_changed');
    expect(lost.header.etag).toBe('"1"');
    expect(lost.body.detail).toMatch(/now coordinates it\. Reload/);
    const after = await read(ids.login!);
    expect(after).toMatchObject({ revision: 1, coordinator: { id: ids[winner] } });
    expect(after.history).toHaveLength(1);
  });

  it('a stale hand-off cannot overwrite a newer one; If-Match and body are checked', async () => {
    const seen = await read(ids.login!);
    const to = seen.coordinator?.id === ids.alice ? ids.dave! : ids.alice!;
    // A teammate hands off first...
    const newer = TaskCoordinator.parse(
      (await assign(ids.login!, to, seen.revision).expect(200)).body,
    );
    expect(newer.history[0]).toMatchObject({
      revision: seen.revision + 1,
      previous: { id: seen.coordinator?.id },
      assignedBy: { id: ids.alice },
    });
    // ...then a hand-off made from the old read is refused.
    const back = seen.coordinator?.id ?? ids.alice!;
    const stale = await assign(ids.login!, back, seen.revision, dave).expect(412);
    expect(stale.body.code).toBe('task_coordinator_changed');
    expect(await read(ids.login!)).toMatchObject({
      revision: newer.revision,
      coordinator: { id: to },
    });
    await rust(alice)
      .put(`/v1/tasks/${ids.login}/coordinator`, { coordinatorId: ids.alice }, h)
      .expect(428);
    await rust(alice)
      .put(`/v1/tasks/${ids.login}/coordinator`, { coordinatorId: ids.alice }, ifm('x'))
      .expect(412);
    await rust(alice)
      .put(
        `/v1/tasks/${ids.login}/coordinator`,
        { coordinatorId: ids.alice, x: 1 },
        ifm(newer.revision),
      )
      .expect(400);
    // The database itself refuses a skipped revision and any rewrite.
    await expect(
      db.su.query(
        `INSERT INTO task_coordinator_assignments (tenant_id, company_id, project_id, task_id, revision, coordinator_id, assigned_by)
         VALUES ($1, $2, $3, $4, 9, $5, $5)`,
        [tenant, ids.company, ids.project, ids.login, ids.alice],
      ),
    ).rejects.toThrow(/next revision/);
    await expect(
      db.su.query(
        `UPDATE task_coordinator_assignments SET coordinator_id = $2 WHERE task_id = $1`,
        [ids.login, ids.alice],
      ),
    ).rejects.toThrow();
  });

  it('suspended, auditor, foreign-tenant and unknown recipients are refused', async () => {
    const cur = await read(ids.pA!);
    for (const who of [ids.carol!, ids.bob!, '00000000-0000-4000-8000-000000000000']) {
      const r = await assign(ids.pA!, who, cur.revision).expect(422);
      expect(r.body.code).toBe('coordinator_not_eligible');
    }
    await suspend(ids.dave!, 'suspended');
    try {
      const r = await assign(ids.pA!, ids.dave!, cur.revision).expect(422);
      expect(r.body.detail).toMatch(/suspended/);
      expect((await read(ids.pA!)).candidates.map((c) => c.id)).toEqual([ids.alice]);
    } finally {
      await suspend(ids.dave!, 'active');
    }
    expect((await read(ids.pA!)).revision).toBe(cur.revision);
    // The database refuses the same, without the API.
    await expect(
      db.su.query(
        `INSERT INTO task_coordinator_assignments (tenant_id, company_id, project_id, task_id, revision, coordinator_id, assigned_by)
         VALUES ($1, $2, $3, $4, 1, $5, $6)`,
        [tenant, ids.company, ids.project, ids.pA, ids.carol, ids.alice],
      ),
    ).rejects.toThrow(/active member/);
    await expect(
      db.su.query(
        `INSERT INTO task_coordinator_assignments (tenant_id, company_id, project_id, task_id, revision, coordinator_id, assigned_by)
         VALUES ($1, $2, $3, $4, 1, $5, $6)`,
        [tenant, ids.company, ids.project, ids.pA, ids.bob, ids.alice],
      ),
    ).rejects.toThrow(/active member|foreign key/);
  });

  it('a suspended coordinator stays identifiable and can be replaced', async () => {
    await assign(ids.pB!, ids.dave!, 0, dave).expect(200);
    await suspend(ids.dave!, 'suspended');
    try {
      const seen = await read(ids.pB!);
      expect(seen.coordinator).toMatchObject({ id: ids.dave, state: 'suspended', you: false });
      const listed = (await page('view=active&limit=50')).items.find((t) => t.id === ids.pB);
      expect(listed?.coordinator).toMatchObject({ id: ids.dave, state: 'suspended' });
      const taken = TaskCoordinator.parse(
        (await assign(ids.pB!, ids.alice!, seen.revision).expect(200)).body,
      );
      expect(taken).toMatchObject({
        revision: 2,
        coordinator: { id: ids.alice },
        history: [{ previous: { id: ids.dave, state: 'suspended' } }, { revision: 1 }],
      });
    } finally {
      await suspend(ids.dave!, 'active');
    }
  });

  it('a read-only caller reads but cannot claim; another tenant sees nothing', async () => {
    const seen = await read(ids.pC!, carol);
    expect(seen).toMatchObject({
      changePermitted: false,
      changeLabel: 'Owners, admins and members can take responsibility for a task',
      candidates: [],
    });
    expect((await assign(ids.pC!, ids.carol!, 0, carol).expect(403)).body.code).toBe('forbidden');
    expect((await assign(ids.pC!, ids.alice!, 0, carol).expect(403)).body.code).toBe('forbidden');
    await rust(bob).get(`/v1/tasks/${ids.pC}/coordinator`, bh).expect(404);
    await rust(bob)
      .put(
        `/v1/tasks/${ids.pC}/coordinator`,
        { coordinatorId: ids.bob },
        { ...bh, 'If-Match': '"0"' },
      )
      .expect(404);
    const r = await rust(bob).get(`/v1/tasks/${ids.pC}/coordinator`, h);
    expect([403, 404]).toContain(r.status);
    // Alice's tenant cannot reach Bob's task either.
    await rust(alice).get(`/v1/tasks/${ids.foreignTask}/coordinator`, h).expect(404);
    await assign(ids.foreignTask!, ids.alice!, 0).expect(404);
    expect((await read(ids.pC!)).revision).toBe(0);
  });

  it('Mine and Unclaimed filter before the limit; cursors are bound to the filter', async () => {
    const mine = await all('view=active&coordinator=mine&limit=1');
    const unclaimed = await all('view=active&coordinator=unclaimed&limit=1');
    const everything = await all('view=active&limit=1');
    expect(new Set(mine).size).toBe(mine.length);
    expect(mine.length + unclaimed.length).toBeLessThanOrEqual(everything.length);
    expect(mine).toContain(ids.search);
    expect(mine).toContain(ids.pB);
    expect(unclaimed).toEqual(expect.arrayContaining([ids.old, ids.pA, ids.pC]));
    for (const id of mine) expect(unclaimed).not.toContain(id);
    // Exactly what the coordinator reads say.
    for (const id of everything) {
      const c = (await read(id)).coordinator;
      expect(mine.includes(id)).toBe(c?.id === ids.alice);
      expect(unclaimed.includes(id)).toBe(c === null);
    }
    // Dave's Mine is his own.
    const daves = await all('view=active&coordinator=mine&limit=50', dave);
    for (const id of daves) expect((await read(id)).coordinator?.id).toBe(ids.dave);
    // A Mine cursor is refused on Unclaimed, on the unfiltered view, and for another reader.
    const first = await page('view=active&coordinator=mine&limit=1');
    expect(first.nextCursor).not.toBeNull();
    const c = encodeURIComponent(first.nextCursor ?? '');
    for (const [who, q] of [
      [alice, `view=active&coordinator=unclaimed&limit=1&cursor=${c}`],
      [alice, `view=active&limit=1&cursor=${c}`],
      [dave, `view=active&coordinator=mine&limit=1&cursor=${c}`],
    ] as const)
      expect(
        (await who.get(`/v1/projects/${ids.project}/tasks?${q}`, h).expect(400)).body.code,
      ).toBe('invalid_cursor');
    // The filter belongs to the Active view.
    for (const q of [
      'view=finished&coordinator=mine',
      'coordinator=unclaimed',
      'view=active&coordinator=all',
    ])
      await alice.get(`/v1/projects/${ids.project}/tasks?${q}`, h).expect(400);
  });

  it('a closed task keeps its last coordinator and refuses changes', async () => {
    const cur = await read(ids.pC!);
    await assign(ids.pC!, ids.dave!, cur.revision).expect(200);
    const t = Task.parse((await alice.get(`/v1/tasks/${ids.pC}`, h).expect(200)).body.task);
    await alice
      .post(
        `/v1/tasks/${ids.pC}/transitions`,
        { to: 'cancelled', reason: 'Not needed' },
        { ...h, 'If-Match': `"${t.version}"` },
      )
      .expect(200);
    const closed = await read(ids.pC!);
    expect(closed).toMatchObject({
      open: false,
      changePermitted: false,
      coordinator: { id: ids.dave },
      candidates: [],
    });
    expect((await assign(ids.pC!, ids.alice!, closed.revision).expect(409)).body.code).toBe(
      'task_coordination_closed',
    );
    // Not in either Active filter any more.
    expect(await all('view=active&coordinator=unclaimed&limit=50')).not.toContain(ids.pC);
    expect(await all('view=active&coordinator=mine&limit=50', dave)).not.toContain(ids.pC);
  });
});
