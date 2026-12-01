import { startNative, stopNative } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, Task, TaskDetail, WorkQueuePage } from '@aicos/contracts';
import { WorkQueueService } from '../reference-api/src/operations/work-queue.service.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';

/**
 * ADR-0138: "Needs attention" pages losslessly on the total order (waitingSince, record id,
 * kind), filters by company and project before the page limit, binds its cursor to the reader
 * and every filter, and the push sender's one-record lookup answers as the list does. Real
 * PostgreSQL and Keycloak tokens; task states only a run reaches and a suspension are arranged.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member, the named reviewer who is suspended
let bob: ApiClient; // owner of another tenant; joins here as a member
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

type Page = ReturnType<typeof WorkQueuePage.parse>;
const queue = async (who: ApiClient, q: Record<string, string>, status = 200) =>
  (
    await who
      .at(native.publicUrl)
      .get(`/v1/tenants/${tenant}/work-queue?${new URLSearchParams(q)}`)
      .expect(status)
  ).body as Page & { code?: string };
async function all(who: ApiClient, q: Record<string, string>) {
  const out: Page['items'] = [];
  let cursor: string | null = null;
  do {
    const page = WorkQueuePage.parse(await queue(who, { ...q, ...(cursor ? { cursor } : {}) }));
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
}
const task = async (project: string, body: Record<string, unknown> = {}) =>
  Task.parse(
    (await alice.post(`/v1/projects/${project}/tasks`, { title: 'Work', ...body }, h).expect(201))
      .body,
  );
async function moveTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
const setState = (userId: string, state: 'active' | 'suspended') =>
  db.su.query(`UPDATE memberships SET state = $3 WHERE tenant_id = $1 AND user_id = $2`, [
    tenant,
    userId,
    state,
  ]);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'queue-pages');
  bh = { 'X-Tenant-Id': await createTenant(bob, 'queue-pages-other') };
  for (const [who, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
    [bob, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant);
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  ids.bob = await me(bob);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Needs attention pagination (ADR-0138)', () => {
  it('pages two kinds of one record with the same timestamp, each exactly once', async () => {
    // A failed task without a run waits since its update; so does its unavailable reviewer.
    const t = await task(p.commerceProject, { title: 'Twin items', reviewerUserId: ids.dave });
    await moveTo(t.id, 'ready', 'running', 'failed');
    await setState(ids.dave, 'suspended');
    try {
      const both = (await all(alice, { limit: '100' })).filter((i) => i.record.id === t.id);
      expect(both.map((i) => i.kind)).toEqual(['failed_run', 'reviewer_unavailable']);
      expect(both[0]!.waitingSince).toBe(both[1]!.waitingSince);

      const seen = (await all(alice, { limit: '1' })).map((i) => `${i.kind}:${i.record.id}`);
      expect(seen.filter((k) => k.endsWith(t.id))).toEqual([
        `failed_run:${t.id}`,
        `reviewer_unavailable:${t.id}`,
      ]);
      expect(new Set(seen).size).toBe(seen.length);

      // Each kind filter still finds its own item; the lookup agrees with the list.
      for (const kind of ['failed_run', 'reviewer_unavailable'] as const) {
        expect((await all(alice, { kind, limit: '1' })).map((i) => i.record.id)).toContain(t.id);
      }
      const covered = await expectQueueParity(api, db, tenant, native.publicUrl);
      expect(covered.failed_run).toBeGreaterThan(0);
      expect(covered.reviewer_unavailable).toBeGreaterThan(0);
    } finally {
      await setState(ids.dave, 'active');
      await moveTo(t.id, 'cancelled');
    }
  });

  it('finds one project’s item behind a larger unrelated backlog on the first page', async () => {
    const backlog: string[] = [];
    for (let n = 0; n < 12; n += 1) {
      const t = await task(p.commerceProject, { title: `Backlog ${n}` });
      await moveTo(t.id, 'ready', 'running', 'failed');
      backlog.push(t.id);
    }
    const target = await task(p.analyticsProject, { title: 'Analytics item' });
    await moveTo(target.id, 'ready', 'running', 'failed');
    try {
      // Unfiltered, the newest item is far behind the first page.
      const first = WorkQueuePage.parse(await queue(alice, { limit: '5' }));
      expect(first.items.map((i) => i.record.id)).not.toContain(target.id);
      expect(first.nextCursor).not.toBeNull();

      const filtered = WorkQueuePage.parse(
        await queue(alice, { project: p.analyticsProject, limit: '5' }),
      );
      expect(filtered.items.map((i) => i.record.id)).toEqual([target.id]);
      expect(filtered.items[0]!.project).toEqual({ id: p.analyticsProject, name: 'Analytics' });
      expect(filtered.nextCursor).toBeNull();
      // Company and project together; a project of no company the filter names finds nothing.
      expect(
        WorkQueuePage.parse(
          await queue(alice, { company: p.company, project: p.analyticsProject, limit: '5' }),
        ).items.map((i) => i.record.id),
      ).toEqual([target.id]);
      const foreign = (
        await bob
          .at(native.publicUrl)
          .get(`/v1/tenants/${bh['X-Tenant-Id']}/work-queue?limit=100`)
          .expect(200)
      ).body as Page;
      expect(foreign.items).toEqual([]);
      expect(
        WorkQueuePage.parse(
          await queue(alice, { project: '00000000-0000-4000-8000-000000000000', limit: '5' }),
        ).items,
      ).toEqual([]);

      // Every item of the project, paged one at a time, is the project's slice of the whole list.
      const whole = (await all(alice, { limit: '100' })).filter(
        (i) => i.project?.id === p.commerceProject,
      );
      const paged = await all(alice, { project: p.commerceProject, limit: '1' });
      expect(paged).toEqual(whole);
      expect(paged.map((i) => i.record.id)).toEqual(expect.arrayContaining(backlog));
    } finally {
      for (const id of [...backlog, target.id]) await moveTo(id, 'cancelled');
    }
  });

  it('the one-record lookup matches the list before and after reassignment', async () => {
    const svc = api.app.get(WorkQueueService);
    const t = await task(p.commerceProject, {
      title: 'Reassigned review',
      reviewerUserId: ids.dave,
    });
    await moveTo(t.id, 'ready', 'running', 'in_review');
    await setState(ids.dave, 'suspended');
    const scopeOf = (userId: string) => ({ tenantId: tenant, userId });
    try {
      const listed = (await all(alice, { limit: '100' })).filter((i) => i.record.id === t.id);
      expect(listed.map((i) => i.kind)).toEqual(['reviewer_unavailable']);
      expect(await svc.item(scopeOf(ids.alice), 'owner', 'reviewer_unavailable', t.id)).toEqual(
        listed[0],
      );
      expect(await svc.item(scopeOf(ids.bob), 'member', 'reviewer_unavailable', t.id)).toBeNull();
      expect(await svc.item(scopeOf(ids.bob), 'member', 'task_review', t.id)).toBeNull();
      await expectQueueParity(api, db, tenant, native.publicUrl);

      const v = TaskDetail.parse((await alice.get(`/v1/tasks/${t.id}`, h).expect(200)).body).task
        .version;
      // A stale version cannot reassign it.
      await alice.patch(`/v1/tasks/${t.id}`, { reviewerUserId: ids.bob }, ifm(v + 1)).expect(412);
      await alice.patch(`/v1/tasks/${t.id}`, { reviewerUserId: ids.bob }, ifm(v)).expect(200);

      expect((await all(alice, { limit: '100' })).map((i) => i.record.id)).not.toContain(t.id);
      expect(await svc.item(scopeOf(ids.alice), 'owner', 'reviewer_unavailable', t.id)).toBeNull();
      const bobs = (await all(bob, { limit: '100' })).filter((i) => i.record.id === t.id);
      expect(bobs.map((i) => i.kind)).toEqual(['task_review']);
      expect(await svc.item(scopeOf(ids.bob), 'member', 'task_review', t.id)).toEqual(bobs[0]);
      const covered = await expectQueueParity(api, db, tenant, native.publicUrl);
      expect(covered.task_review).toBeGreaterThan(0);
    } finally {
      await setState(ids.dave, 'active');
      await moveTo(t.id, 'ready', 'cancelled');
    }
  });

  it('refuses a cursor reused by another reader or with a changed filter', async () => {
    const made: string[] = [];
    for (let n = 0; n < 3; n += 1) {
      const t = await task(p.commerceProject, { title: `Cursor ${n}` });
      await moveTo(t.id, 'ready', 'running', 'failed');
      made.push(t.id);
    }
    try {
      const q = { company: p.company, limit: '1' };
      const first = WorkQueuePage.parse(await queue(alice, q));
      const cursor = first.nextCursor!;
      expect(cursor).toBeTruthy();
      // The same reader and filters continue.
      WorkQueuePage.parse(await queue(alice, { ...q, cursor }));
      // Another reader in the same tenant is refused.
      expect((await queue(dave, { ...q, cursor }, 400)).code).toBe('invalid_cursor');
      // A changed or dropped filter is refused.
      for (const changed of [
        { limit: '1' },
        { ...q, kind: 'failed_run' },
        { ...q, project: p.commerceProject },
        { ...q, company: p.company.replace(/.$/, (c) => (c === '0' ? '1' : '0')) },
      ])
        expect((await queue(alice, { ...changed, cursor }, 400)).code).toBe('invalid_cursor');
      // An altered cursor is refused.
      expect((await queue(alice, { ...q, cursor: `${cursor}x` }, 400)).code).toBe('invalid_cursor');
      // The auditor's queue carries none of the tasks to act on.
      expect((await all(carol, { limit: '100' })).map((i) => i.record.id)).not.toEqual(
        expect.arrayContaining(made),
      );
    } finally {
      for (const id of made) await moveTo(id, 'cancelled');
    }
  });
});
