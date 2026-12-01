import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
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
 * ADR-0140: a returning reader reads an earlier period of company "Changes since" by naming its
 * end (`until`) on the first page. Adjacent periods `(earlier, boundary]` and `(boundary, later]`
 * share no entry; the end is bound to cursors and review tokens; marking stays per entry, so a
 * late-committed entry in an earlier period surfaces unreviewed when that period is reopened.
 * Entries are task transitions recorded through the public API; their times are moved with the
 * superuser only to place them around the boundary.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
/** The boundary between the two periods, two hours ago (to the millisecond). */
const boundary = new Date(Math.floor((Date.now() - 120 * MIN) / 1000) * 1000);
const iso = (d: Date | number) => new Date(d).toISOString();
const B = iso(boundary);
const earlier = { since: iso(boundary.getTime() - 60 * MIN), until: B };
const later = { since: B, until: iso(boundary.getTime() + 60 * MIN) };

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
const key = (i: Item) => `${i.source.type}:${i.source.id}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

const url = (q: Record<string, string | string[]>, company = p.company) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) sp.append(k, x);
  return `/v1/companies/${company}/changes?${sp}`;
};
const changes = async (who: ApiClient, q: Record<string, string | string[]>) =>
  ChangesPage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(url({ limit: '100', ...q }), h)
        .expect(200)
    ).body,
  );
const reviewUrl = `/v1/companies/${'{c}'}/changes/reviews`;
const review = (who: ApiClient, b: Record<string, unknown>) =>
  who.at(native.publicUrl).post(reviewUrl.replace('{c}', p.company), b, h);

const task = async (title: string, project: string) =>
  Task.parse((await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);
const move = async (id: string, to: string) => {
  const t = Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
  return TaskTransitionResult.parse(
    (
      await alice
        .post(`/v1/tasks/${id}/transitions`, { to, reason: 'go' }, ifm(t.version))
        .expect(200)
    ).body,
  );
};
/** A task moved to ready, its transition placed at `at` (superuser, triggers off briefly). */
async function changeAt(title: string, at: Date, project = p.commerceProject) {
  const t = await task(title, project);
  await move(t.id, 'ready');
  await db.su.query(`SET session_replication_role = replica`);
  try {
    await db.su.query(`UPDATE task_transitions SET created_at = $2 WHERE task_id = $1`, [
      t.id,
      at.toISOString(),
    ]);
  } finally {
    await db.su.query(`SET session_replication_role = DEFAULT`);
  }
  return (
    await db.su.query<{ id: string }>(`SELECT id FROM task_transitions WHERE task_id = $1`, [t.id])
  ).rows[0]!.id;
}
const transition = (id: string) => `task_transition:${id}`;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'changes-period');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };

  ids.e1 = await changeAt('Before the boundary', new Date(boundary.getTime() - 30 * MIN));
  ids.e0 = await changeAt('On the boundary', boundary);
  ids.e2 = await changeAt('After the boundary', new Date(boundary.getTime() + 30 * MIN));
  ids.a1 = await changeAt(
    'Analytics, earlier',
    new Date(boundary.getTime() - 20 * MIN),
    p.analyticsProject,
  );
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('reading an earlier period of company changes (ADR-0140)', () => {
  it('pages backward across two periods; an entry on the boundary appears once', async () => {
    const after = await changes(alice, later);
    expect(after.window).toEqual(later);
    expect(after.items.map(key)).toEqual([transition(ids.e2!)]);

    // The earlier period, one entry per page, ends exactly on the boundary (inclusive).
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page = await changes(alice, {
        ...earlier,
        limit: '1',
        ...(cursor ? { cursor } : {}),
      });
      expect(page.window).toEqual(earlier);
      seen.push(...page.items.map(key));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([transition(ids.e1!), transition(ids.a1!), transition(ids.e0!)]);

    const both = [...seen, ...after.items.map(key)];
    expect(new Set(both).size).toBe(both.length);
    expect(both.filter((k) => k === transition(ids.e0!))).toHaveLength(1);

    // The latest window starting at the boundary also leaves the boundary entry out.
    const latest = await changes(alice, { since: B });
    expect(latest.items.map(key)).toEqual([transition(ids.e2!)]);
    expect(Date.parse(latest.window.until)).toBeGreaterThan(Date.parse(later.until));

    // The project filter applies inside the period too.
    const analytics = await changes(alice, { ...earlier, project: p.analyticsProject });
    expect(analytics.items.map(key)).toEqual([transition(ids.a1!)]);
  });

  it('binds the end to cursors', async () => {
    const page = ChangesPage.parse(
      (await alice.get(url({ ...earlier, limit: '1' }), h).expect(200)).body,
    );
    const continued = url({ ...earlier, limit: '1', cursor: page.nextCursor! });
    const legacy = (await alice.get(continued, h).expect(200)).body;
    const migrated = (await alice.at(native.publicUrl).get(continued, h).expect(200)).body;
    expect(migrated.items).toEqual(legacy.items);
    expect(migrated.nextCursor).toEqual(legacy.nextCursor);
    expect(page.nextCursor).toEqual(expect.any(String));
    for (const q of [
      { since: earlier.since },
      { since: earlier.since, until: iso(boundary.getTime() - MIN) },
      { since: earlier.since, until: B, view: 'unreviewed' },
      { since: earlier.since, until: B, project: p.commerceProject },
    ]) {
      const r = await alice
        .at(native.publicUrl)
        .get(url({ ...q, limit: '1', cursor: page.nextCursor! }), h)
        .expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    // A latest-window cursor is not accepted with an end either.
    const fresh = await changes(alice, { since: earlier.since, limit: '1' });
    const r = await alice
      .at(native.publicUrl)
      .get(url({ ...earlier, limit: '1', cursor: fresh.nextCursor! }), h)
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('marks only returned entries, and a late entry surfaces unreviewed on reopening', async () => {
    const first = await changes(dave, { ...earlier, view: 'unreviewed', limit: '2' });
    expect(first.items.map(key)).toEqual([transition(ids.e1!), transition(ids.a1!)]);
    const marked = ChangeReviewResult.parse(
      (await review(dave, { token: first.reviewToken, ...earlier }).expect(200)).body,
    );
    expect(marked).toEqual({ marked: 2, alreadyReviewed: 0 });
    // Only those two: the boundary entry (not returned) stays unreviewed.
    const again = await changes(dave, { ...earlier, view: 'unreviewed' });
    expect(again.items.map(key)).toEqual([transition(ids.e0!)]);

    // A change committed after that visit, with a time inside the earlier period.
    ids.late = await changeAt('Committed late', new Date(boundary.getTime() - 40 * MIN));
    const reopened = await changes(dave, { ...earlier, view: 'unreviewed' });
    expect(reopened.items.map(key)).toEqual([transition(ids.late!), transition(ids.e0!)]);
    expect(reopened.items.every((i) => i.reviewedAt === null)).toBe(true);
    // The marks were dave's: alice still sees every entry of the period unreviewed.
    expect((await changes(alice, { ...earlier, view: 'unreviewed' })).items).toHaveLength(4);
  });

  it('refuses tokens replayed with another end, reader or project filter', async () => {
    const page = await changes(alice, { ...earlier, view: 'unreviewed' });
    expect(page.reviewToken).toEqual(expect.any(String));
    const token = page.reviewToken;
    for (const [who, b] of [
      // Another end, or none (the latest window).
      [alice, { token, since: earlier.since, until: iso(boundary.getTime() - MIN) }],
      [alice, { token, since: earlier.since }],
      [alice, { token, since: earlier.since, until: later.until }],
      // Another project filter.
      [alice, { token, ...earlier, project: [p.commerceProject] }],
      // Another reader.
      [dave, { token, ...earlier }],
    ] as const) {
      const r = await review(who, b).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    // A latest-window token is not accepted for a period.
    const fresh = await changes(alice, { since: earlier.since });
    await review(alice, { token: fresh.reviewToken, ...earlier }).expect(400);
    // Nothing above marked anything for alice.
    expect((await changes(alice, { ...earlier, view: 'unreviewed' })).items).toHaveLength(4);
    // The page's own end works.
    expect(
      ChangeReviewResult.parse((await review(alice, { token, ...earlier }).expect(200)).body),
    ).toEqual({ marked: 4, alreadyReviewed: 0 });
  });

  it('rejects future ends, inverted and oversized windows', async () => {
    const now = Date.now();
    for (const q of [
      // In the future.
      { since: iso(now - DAY), until: iso(now + 10 * MIN) },
      // Inverted, or empty.
      { since: B, until: earlier.since },
      { since: B, until: B },
      // Longer than 90 days.
      { since: iso(boundary.getTime() - 91 * DAY), until: B },
      // An end without a start.
      { until: B },
      // Not a timestamp.
      { since: earlier.since, until: 'yesterday' },
    ]) {
      const r = await alice.at(native.publicUrl).get(url(q), h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    // Exactly 90 days is allowed.
    await alice
      .at(native.publicUrl)
      .get(url({ since: iso(boundary.getTime() - 90 * DAY), until: B }), h)
      .expect(200);
  });

  it('keeps other tenants and unknown companies out', async () => {
    await bob.at(native.publicUrl).get(url(earlier), h).expect(404);
    await alice.at(native.publicUrl).get(url(earlier, randomUUID()), h).expect(404);
    await api.anon.at(native.publicUrl).get(url(earlier), h).expect(401);
  });
});
