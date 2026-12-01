import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangeReviewResult,
  ChangesPage,
  InvitationCreated,
  Task,
  TaskTransitionResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0135: each reader marks company "Changes since" entries reviewed, per entry, with the
 * page's sealed review token. Entries are task transitions recorded through the public API;
 * timestamps are moved with the superuser only where a test needs equal or earlier instants.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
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
/** Before anything below was recorded. */
const since = new Date(Date.now() - 60_000).toISOString();

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
type Q = Record<string, string | string[]>;
const key = (i: Item) => `${i.source.type}:${i.source.id}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const url = (company: string, q: Q = {}) => {
  const sp = new URLSearchParams({ since });
  for (const [k, v] of Object.entries(q))
    for (const x of [v].flat()) {
      if (k === 'since') sp.set(k, x);
      else sp.append(k, x);
    }
  return `/v1/companies/${company}/changes?${sp}`;
};
const changes = async (who: ApiClient, q: Q = {}, company = p.company) =>
  ChangesPage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(url(company, { limit: '100', ...q }), h)
        .expect(200)
    ).body,
  );
const reviewUrl = (company = p.company) => `/v1/companies/${company}/changes/reviews`;
const body = (page: Page, project?: string[]) => ({
  token: page.reviewToken,
  since,
  ...(project ? { project } : {}),
});
const review = async (who: ApiClient, page: Page, project?: string[]) =>
  ChangeReviewResult.parse(
    (await who.at(native.publicUrl).post(reviewUrl(), body(page, project), h).expect(200)).body,
  );
const reviewRows = async () =>
  Number((await db.su.query<{ n: string }>(`SELECT count(*) AS n FROM change_reviews`)).rows[0]!.n);

const task = async (title: string, project: string) =>
  Task.parse((await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);
const move = async (id: string, to: string, reason = 'go') => {
  const t = Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
  return TaskTransitionResult.parse(
    (await alice.post(`/v1/tasks/${id}/transitions`, { to, reason }, ifm(t.version)).expect(200))
      .body,
  );
};
/** Rewrite an immutable transition's time (superuser, triggers off for this statement only). */
const setTime = async (sqlTime: string, args: unknown[]) => {
  await db.su.query(`SET session_replication_role = replica`);
  try {
    await db.su.query(sqlTime, args);
  } finally {
    await db.su.query(`SET session_replication_role = DEFAULT`);
  }
};

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'reviews-tenant');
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
  ids.dave = (await dave.get('/v1/me').expect(200)).body.id as string;

  // Three tasks in each of two projects, each moved to ready: six transitions.
  for (const [n, project] of [
    ['c1', p.commerceProject],
    ['c2', p.commerceProject],
    ['c3', p.commerceProject],
    ['a1', p.analyticsProject],
    ['a2', p.analyticsProject],
    ['a3', p.analyticsProject],
  ] as const) {
    ids[n] = (await task(`Task ${n}`, project)).id;
    await move(ids[n], 'ready');
  }
  // All six at one instant, so paging walks equal timestamps across projects.
  await setTime(
    `UPDATE task_transitions SET created_at = date_trunc('milliseconds', now()) - interval '5 seconds'
      WHERE task_id = ANY($1::uuid[])`,
    [[ids.c1, ids.c2, ids.c3, ids.a1, ids.a2, ids.a3]],
  );

  // A second company in the same tenant, with one change of its own.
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
  ids.otherTask = (await task('Globex task', ids.otherProject)).id;
  await move(ids.otherTask, 'ready');

  ids.bobTenant = await createTenant(bob, 'reviews-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  ids.bobCompany = (
    await bob
      .post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'other-co', name: 'O' })
      .expect(201)
  ).body.id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('marking company changes reviewed (ADR-0135)', () => {
  it('reads without side effects: nothing is marked by opening the feed', async () => {
    const all = await changes(alice);
    await changes(alice, { view: 'unreviewed' });
    await changes(dave, { view: 'unreviewed', limit: '2' });
    expect(await reviewRows()).toBe(0);
    expect(all.items).toHaveLength(6);
    expect(all.items.every((i) => i.reviewedAt === null)).toBe(true);
    expect(all.reviewToken).toEqual(expect.any(String));
    expect((await changes(alice, { view: 'unreviewed' })).items.map(key)).toEqual(
      all.items.map(key),
    );
    // An empty page has nothing to mark.
    const empty = await changes(alice, { since: new Date(Date.now() - 1000).toISOString() });
    expect(empty.items).toEqual([]);
    expect(empty.reviewToken).toBeNull();
  });

  it('pages through equal timestamps, each entry disappearing once for that reader only', async () => {
    const all = (await changes(alice)).items.map(key);
    expect(new Set((await changes(alice)).items.map((i) => i.at)).size).toBe(1);
    const seen: string[] = [];
    for (let round = 0; round < 10; round++) {
      const page = await changes(alice, { view: 'unreviewed', limit: '2' });
      if (page.items.length === 0) break;
      expect(page.items.every((i) => i.reviewedAt === null)).toBe(true);
      seen.push(...page.items.map(key));
      expect(await review(alice, page)).toEqual({ marked: page.items.length, alreadyReviewed: 0 });
      // The same page twice: nothing more is marked.
      expect((await alice.post(reviewUrl(), body(page), h).expect(200)).body).toEqual({
        marked: 0,
        alreadyReviewed: page.items.length,
      });
    }
    expect(seen).toEqual(all);
    expect(new Set(seen).size).toBe(all.length);
    expect(await reviewRows()).toBe(6);

    // Another device: a fresh sign-in of the same person sees nothing unreviewed.
    const alice2 = await api.as('alice@alpha.test');
    expect((await changes(alice2, { view: 'unreviewed' })).items).toEqual([]);
    const marked = await changes(alice2);
    expect(marked.items.map(key)).toEqual(all);
    expect(marked.items.every((i) => i.reviewedAt !== null)).toBe(true);
    // A teammate still sees every entry unreviewed.
    const theirs = await changes(dave, { view: 'unreviewed' });
    expect(theirs.items.map(key)).toEqual(all);
    expect(theirs.items.every((i) => i.reviewedAt === null)).toBe(true);
  });

  it('keeps marks across project filters', async () => {
    const commerce = await changes(dave, { view: 'unreviewed', project: p.commerceProject });
    expect(commerce.items).toHaveLength(3);
    expect(commerce.items.every((i) => i.project.id === p.commerceProject)).toBe(true);
    // The token is bound to the filter it was issued under.
    await dave.at(native.publicUrl).post(reviewUrl(), body(commerce), h).expect(400);
    await dave
      .at(native.publicUrl)
      .post(reviewUrl(), body(commerce, [p.analyticsProject]), h)
      .expect(400);
    expect(await review(dave, commerce, [p.commerceProject])).toEqual({
      marked: 3,
      alreadyReviewed: 0,
    });
    const rest = await changes(dave, { view: 'unreviewed' });
    expect(rest.items).toHaveLength(3);
    expect(rest.items.every((i) => i.project.id === p.analyticsProject)).toBe(true);
    expect((await changes(dave, { view: 'unreviewed', project: p.commerceProject })).items).toEqual(
      [],
    );
    // Both projects chosen, in either order: the commerce entries stay marked.
    const both = await changes(dave, {
      view: 'unreviewed',
      project: [p.analyticsProject, p.commerceProject],
    });
    expect(both.items.map(key)).toEqual(rest.items.map(key));
    expect(await review(dave, both, [p.commerceProject, p.analyticsProject])).toEqual({
      marked: 3,
      alreadyReviewed: 0,
    });
    expect((await changes(dave, { view: 'unreviewed' })).items).toEqual([]);
  });

  it('shows a late row with an earlier source time as unreviewed in an overlapping window', async () => {
    // The auditor reads and marks everything visible now.
    const now = await changes(carol, { view: 'unreviewed' });
    expect(now.items).toHaveLength(6);
    expect(await review(carol, now)).toEqual({ marked: 6, alreadyReviewed: 0 });
    // A row whose transaction committed after that read, with a source time before every
    // entry already reviewed.
    const late = await task('Late commit', p.analyticsProject);
    await move(late.id, 'ready');
    const lateRow = (
      await db.su.query<{ id: string }>(`SELECT id FROM task_transitions WHERE task_id = $1`, [
        late.id,
      ])
    ).rows[0]!;
    await setTime(
      `UPDATE task_transitions SET created_at = (
         SELECT min(created_at) - interval '1 millisecond' FROM task_transitions
          WHERE task_id = ANY($2::uuid[])) WHERE id = $1`,
      [lateRow.id, [ids.c1, ids.a1]],
    );
    // A window that starts earlier still overlaps it: only the late row is unreviewed.
    const overlapping = await changes(carol, {
      view: 'unreviewed',
      since: new Date(Date.parse(since) - 3_600_000).toISOString(),
    });
    expect(overlapping.items.map(key)).toEqual([`task_transition:${lateRow.id}`]);
    const sameWindow = await changes(carol, { view: 'unreviewed' });
    expect(sameWindow.items.map(key)).toEqual([`task_transition:${lateRow.id}`]);
    expect(sameWindow.items[0]!.at < now.items[0]!.at).toBe(true);
    // Everyone who marked before sees it too, as the oldest entry of the window.
    const forAlice = await changes(alice, { view: 'unreviewed' });
    expect(forAlice.items.map(key)).toEqual([`task_transition:${lateRow.id}`]);
    expect((await changes(alice)).items[0]!.source.id).toBe(lateRow.id);
    expect(await review(carol, sameWindow)).toEqual({ marked: 1, alreadyReviewed: 0 });
    expect((await changes(carol, { view: 'unreviewed' })).items).toEqual([]);
  });

  it('rejects another reader’s token and a modified company, window or page', async () => {
    const page = await changes(alice, { limit: '2' });
    const before = await reviewRows();
    // Another reader (same tenant, same page).
    const r = await dave.at(native.publicUrl).post(reviewUrl(), body(page), h).expect(400);
    expect(r.body.code).toBe('invalid_cursor');
    await carol.at(native.publicUrl).post(reviewUrl(), body(page), h).expect(400);
    // Another company in the same tenant, and another window start.
    await alice.at(native.publicUrl).post(reviewUrl(ids.otherCompany), body(page), h).expect(400);
    await alice
      .at(native.publicUrl)
      .post(reviewUrl(), { ...body(page), since: new Date(Date.parse(since) - 1).toISOString() }, h)
      .expect(400);
    // A modified page: payload edited (an entry added), or a tag that does not match.
    const [payload, tag] = page.reviewToken!.split('.');
    const value = JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')) as {
      e: [number, string][];
    };
    value.e.push([0, randomUUID()]);
    const forged = `${Buffer.from(JSON.stringify(value)).toString('base64url')}.${tag}`;
    await alice
      .at(native.publicUrl)
      .post(reviewUrl(), { ...body(page), token: forged }, h)
      .expect(400);
    await alice
      .at(native.publicUrl)
      .post(reviewUrl(), { ...body(page), token: `${payload}.x${tag}` }, h)
      .expect(400);
    // A cursor is not a review token.
    const paged = await changes(alice, { limit: '1' });
    await alice
      .at(native.publicUrl)
      .post(reviewUrl(), { ...body(paged), token: paged.nextCursor }, h)
      .expect(400);
    // Strict body.
    await alice
      .at(native.publicUrl)
      .post(reviewUrl(), { ...body(page), until: since }, h)
      .expect(400);
    await alice.at(native.publicUrl).post(reviewUrl(), { since }, h).expect(400);
    // A cursor from the full view does not continue the unreviewed view.
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { limit: '1', cursor: paged.nextCursor! }), h)
      .expect(200);
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { limit: '1', view: 'unreviewed', cursor: paged.nextCursor! }), h)
      .expect(400);
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { view: 'later' }), h)
      .expect(400);
    expect(await reviewRows()).toBe(before);
  });

  it('is not usable from another tenant, without membership or signed out', async () => {
    const page = await changes(dave, { limit: '2' });
    await bob.at(native.publicUrl).post(reviewUrl(), body(page), bh).expect(404);
    await bob.at(native.publicUrl).post(reviewUrl(), body(page), h).expect(404);
    await dave.at(native.publicUrl).post(reviewUrl(ids.bobCompany), body(page), h).expect(404);
    await dave.at(native.publicUrl).post(reviewUrl(randomUUID()), body(page), h).expect(404);
    await api.anon.at(native.publicUrl).post(reviewUrl(), body(page), h).expect(401);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      await dave.at(native.publicUrl).post(reviewUrl(), body(page), h).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
    // Still valid once the membership is active again (read authorization is checked now).
    // (Its first entry is the late row, which dave has not marked yet.)
    expect(page.items[0]!.reviewedAt).toBeNull();
    expect(await review(dave, page)).toEqual({ marked: 1, alreadyReviewed: 1 });
  });

  it('keeps each reader’s marks private under row security', async () => {
    const rows = await db.su.query<{ user_id: string; n: string }>(
      `SELECT user_id, count(*) AS n FROM change_reviews GROUP BY user_id`,
    );
    expect(rows.rows.length).toBe(3);
    // As the runtime role in dave's context, only his rows are visible.
    const app = new pg.Client({ connectionString: db.runtimeUrl });
    await app.connect();
    try {
      await app.query('BEGIN');
      await app.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenant]);
      await app.query(`SELECT set_config('app.user_id', $1, true)`, [ids.dave]);
      const mine = await app.query<{ user_id: string }>(`SELECT user_id FROM change_reviews`);
      expect(mine.rows.length).toBeGreaterThan(0);
      expect(mine.rows.every((r) => r.user_id === ids.dave)).toBe(true);
      await expect(
        app.query(
          `INSERT INTO change_reviews (tenant_id, company_id, user_id, source_type, source_id)
           SELECT $1, $2, user_id, 'task_transition', gen_random_uuid() FROM memberships
            WHERE tenant_id = $1 AND user_id <> $3 LIMIT 1`,
          [tenant, p.company, ids.dave],
        ),
      ).rejects.toThrow();
      await app.query('ROLLBACK');
    } finally {
      await app.end();
    }
  });
});
