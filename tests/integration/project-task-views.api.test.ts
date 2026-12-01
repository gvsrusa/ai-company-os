import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACTIVE_TASK_STATES,
  InvitationCreated,
  ProjectDashboard,
  Task,
  TaskPage,
  TaskTransitionResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';

/**
 * ADR-0144: the project's Active and Finished task views. Project, view and state are applied
 * before the limit; Active rows are ordered by state priority, then most recently updated, then
 * id; the cursor is bound to the project, view and state. Real PostgreSQL and Keycloak tokens;
 * only timestamps and the states only a run reaches are arranged directly.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor: reads
let bob: ApiClient; // owner of another tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let shop: string;
let kiosk: string;
let blocked: { id: string; version: number };

const page = async (project: string, query: string, who = alice, headers = h) => {
  const path = `/v1/projects/${project}/tasks?${query}`;
  const migrated =
    who === alice
      ? rustAlice
      : client(native.publicUrl, who === bob ? 'bob@beta.test' : 'carol@alpha.test');
  const [original, rust] = await Promise.all(
    [who, migrated].map((server) => server.get(path, headers).expect(200)),
  );
  expect(rust.body).toEqual(original.body);
  return TaskPage.parse(rust.body);
};
const counts = async (project: string) =>
  ProjectDashboard.parse((await alice.get(`/v1/projects/${project}/dashboard`, h).expect(200)).body)
    .counts.tasksByState;
const create = async (project: string, title: string) =>
  Task.parse((await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);
/** States only a run reaches, arranged one legal step at a time. */
async function moveTo(taskId: string, ...states: string[]) {
  for (const s of states)
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, s]);
}
/** Arranges `updated_at`, which the versioning trigger otherwise sets to now(). */
async function stamp(sqlText: string, params: unknown[]) {
  await db.su.query('BEGIN');
  await db.su.query(`SET LOCAL session_replication_role = replica`);
  await db.su.query(sqlText, params);
  await db.su.query('COMMIT');
}
/** Every page of a view, following the cursor. */
async function all(project: string, query: string) {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const p: { items: { id: string }[]; nextCursor: string | null } = await page(
      project,
      `${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    ids.push(...p.items.map((x) => x.id));
    cursor = p.nextCursor;
  } while (cursor);
  return ids;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'task-views');
  bh = { 'X-Tenant-Id': await createTenant(bob, 'task-views-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  h = { 'X-Tenant-Id': tenant };
  const company = (
    await alice.post(`/v1/tenants/${tenant}/companies`, { slug: 'acme', name: 'Acme' }).expect(201)
  ).body.id as string;
  shop = (
    await alice
      .post(`/v1/companies/${company}/projects`, { slug: 'shop', name: 'Shop' }, h)
      .expect(201)
  ).body.id as string;
  kiosk = (
    await alice
      .post(`/v1/companies/${company}/projects`, { slug: 'kiosk', name: 'Kiosk' }, h)
      .expect(201)
  ).body.id as string;

  // More than a page (limit 25) of older finished work, created before anything else.
  const old: string[] = [];
  for (let i = 0; i < 30; i++) old.push((await create(shop, `Old work ${i}`)).id);
  for (const [i, id] of old.entries())
    await moveTo(
      id,
      ...(i % 5 === 0 ? ['cancelled'] : ['ready', 'running', 'in_review', 'accepted']),
    );
  await stamp(
    `UPDATE tasks SET updated_at = '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 minute'
       FROM unnest($1::uuid[]) WITH ORDINALITY AS o(id, n) WHERE tasks.id = o.id`,
    [old],
  );
  // Open work of every active state but blocked, created after the finished tasks.
  const path: Record<string, string[]> = {
    proposed: [],
    ready: ['ready'],
    running: ['ready', 'running'],
    in_review: ['ready', 'running', 'in_review'],
    failed: ['ready', 'running', 'failed'],
  };
  for (const [s, states] of Object.entries(path))
    await moveTo((await create(shop, `Open ${s}`)).id, ...states);
  // The newest task becomes blocked through the API, as a person blocks it.
  const fresh = await create(shop, 'Checkout fails on Safari');
  const ready = TaskTransitionResult.parse(
    (
      await alice
        .post(
          `/v1/tasks/${fresh.id}/transitions`,
          { to: 'ready', reason: 'go' },
          { ...h, 'If-Match': `"${fresh.version}"` },
        )
        .expect(200)
    ).body,
  );
  const b = TaskTransitionResult.parse(
    (
      await alice
        .post(
          `/v1/tasks/${fresh.id}/transitions`,
          { to: 'blocked', reason: 'waiting on the payment provider' },
          { ...h, 'If-Match': `"${ready.version}"` },
        )
        .expect(200)
    ).body,
  );
  blocked = { id: b.id, version: b.version };
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Project task views (ADR-0144)', () => {
  it('keeps the creation-order listing for callers that ask for it', async () => {
    const first = await page(shop, 'limit=25');
    expect(first.items).toHaveLength(25);
    expect(first.items.every((x) => x.title.startsWith('Old work'))).toBe(true);
    expect(first.items.map((x) => x.id)).not.toContain(blocked.id);
    expect((await page(shop, 'view=created&limit=25')).items).toEqual(first.items);
  });

  it('puts a newly blocked task on the first Active page and under the blocked count', async () => {
    const active = await page(shop, 'view=active&limit=25');
    expect(active.nextCursor).toBeNull();
    expect(active.items.map((x) => x.state)).toEqual([
      'failed',
      'blocked',
      'in_review',
      'running',
      'ready',
      'proposed',
    ]);
    expect(active.items[1]!.id).toBe(blocked.id);
    // The auditor reads the same view.
    expect((await page(shop, 'view=active&limit=25', carol)).items).toEqual(active.items);

    const byState = await counts(shop);
    expect(byState.blocked).toBe(1);
    const onlyBlocked = await page(shop, 'view=active&state=blocked');
    expect(onlyBlocked.items.map((x) => x.id)).toEqual([blocked.id]);
    // Every count matches its filtered list, with the same state definitions.
    for (const s of ACTIVE_TASK_STATES)
      expect((await all(shop, `view=active&state=${s}&limit=100`)).length).toBe(byState[s] ?? 0);
    const activeTotal = ACTIVE_TASK_STATES.reduce((n, s) => n + (byState[s] ?? 0), 0);
    expect(active.items).toHaveLength(activeTotal);
  });

  it('pages Finished independently, newest first, each row exactly once', async () => {
    const first = await page(shop, 'view=finished&limit=25');
    expect(first.items).toHaveLength(25);
    expect(first.items[0]!.title).toBe('Old work 29');
    expect(first.items.every((x) => x.state === 'accepted' || x.state === 'cancelled')).toBe(true);
    const ids = await all(shop, 'view=finished&limit=7');
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
    const cancelled = await all(shop, 'view=finished&state=cancelled&limit=4');
    expect(cancelled.length).toBe((await counts(shop)).cancelled);
  });

  it('pages rows with equal state and update time exactly once, in id order', async () => {
    const tied: string[] = [];
    for (let i = 0; i < 7; i++) tied.push((await create(kiosk, `Tied ${i}`)).id);
    for (const id of tied) await moveTo(id, 'ready');
    await stamp(`UPDATE tasks SET updated_at = '2026-03-01T12:00:00.123456Z' WHERE id = ANY($1)`, [
      tied,
    ]);
    const ids = await all(kiosk, 'view=active&limit=2');
    expect(ids).toEqual([...tied].sort());
    expect(await all(kiosk, 'view=active&state=ready&limit=3')).toEqual([...tied].sort());
  });

  it('refuses a cursor reused on another project, view or state', async () => {
    const c = (await page(shop, 'view=finished&limit=5')).nextCursor!;
    const q = `cursor=${encodeURIComponent(c)}&limit=5`;
    for (const [project, filters] of [
      [kiosk, 'view=finished'],
      [shop, 'view=active'],
      [shop, 'view=finished&state=accepted'],
      [shop, 'view=created'],
    ] as const) {
      const r = await rustAlice.get(`/v1/projects/${project}/tasks?${filters}&${q}`, h).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    // A creation-order cursor is not an Active cursor either.
    const created = (await page(shop, 'limit=5')).nextCursor!;
    const r = await alice
      .get(`/v1/projects/${shop}/tasks?view=active&cursor=${encodeURIComponent(created)}`, h)
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
    // The same cursor on its own list still works.
    expect((await page(shop, `view=finished&${q}`)).items).toHaveLength(5);
  });

  it('updates both the count and the list once the blocker clears', async () => {
    await alice
      .post(
        `/v1/tasks/${blocked.id}/transitions`,
        { to: 'ready', reason: 'provider fixed' },
        { ...h, 'If-Match': `"${blocked.version}"` },
      )
      .expect(200);
    expect((await counts(shop)).blocked ?? 0).toBe(0);
    expect((await page(shop, 'view=active&state=blocked')).items).toEqual([]);
    const ready = await page(shop, 'view=active&state=ready');
    expect(ready.items[0]!.id).toBe(blocked.id);
  });

  it('validates the view and state and isolates tenants', async () => {
    for (const bad of [
      'view=open',
      'view=active&state=accepted',
      'view=finished&state=blocked',
      'state=blocked',
      'view=active&state=nope',
      'view=active&other=1',
    ]) {
      const r = await rustAlice.get(`/v1/projects/${shop}/tasks?${bad}`, h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    // Another tenant cannot see the project; nor read this tenant without a membership.
    const foreign = await bob.get(`/v1/projects/${shop}/tasks?view=active`, bh).expect(404);
    expect(foreign.body.code).toBe('not_found');
    const denied = await bob.get(`/v1/projects/${shop}/tasks?view=active`, h);
    expect([403, 404]).toContain(denied.status);
    await alice.get(`/v1/projects/${randomUUID()}/tasks?view=active`, h).expect(404);
  });
});
