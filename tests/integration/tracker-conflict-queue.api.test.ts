import { startNative, stopNative } from '../support/native-api.js';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  Task,
  TaskDetail,
  TrackerConflict,
  TrackerLink,
  TrackerSyncResult,
  WorkQueuePage,
  queueLinkPath,
} from '@aicos/contracts';
import { GitHubRepositoryService, tenantSecretPrefix } from '@aicos/integrations';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { expectQueueParity } from '../support/queue-parity.js';
import { WorkQueueService } from '../reference-api/src/operations/work-queue.service.js';

/**
 * ADR-0158: an open GitHub Issues sync conflict is a My Work item for owners and admins
 * (`tracker.resolve`), one per stored conflict, showing the task, project, issue and waiting
 * time and opening the conflict's side-by-side versions. Resolving removes it at once; a later
 * conflict on the same link is a new item; members and other tenants see none; reading the
 * queue never calls GitHub. GitHub is a local stand-in for its issues API; PostgreSQL with RLS
 * and Keycloak tokens are real.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: TestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};

interface FakeIssue {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  state_reason: string | null;
  labels: string[];
  updated_at: string;
}
const gh = {
  server: undefined as Server | undefined,
  url: '',
  issues: new Map<number, FakeIssue>(),
  next: 100,
  clock: 0,
  /** Requests GitHub received (reads included). */
  calls: 0,
};
const tick = () => new Date(Date.UTC(2026, 10, 17, 0, 0, ++gh.clock)).toISOString();
const raw = (i: FakeIssue) => ({
  ...i,
  html_url: `https://github.com/acme/orders/issues/${i.number}`,
  labels: i.labels.map((name) => ({ name })),
});
const touch = (n: number, change: Partial<FakeIssue>) => {
  const i = gh.issues.get(n);
  if (!i) throw new Error(`no issue ${n}`);
  Object.assign(i, change, { updated_at: tick() });
};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const task = async (id: string) =>
  TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body).task;
const sync = async (linkId: string) =>
  TrackerSyncResult.parse(
    (await dave.post(`/v1/tracker-links/${linkId}/sync`, {}, h).expect(200)).body,
  );
const queue = async (c: ApiClient, q: Record<string, string> = {}, t = tenant) => {
  const s = new URLSearchParams({ kind: 'tracker_conflict', limit: '100', ...q });
  const r = await c.at(native.publicUrl).get(`/v1/tenants/${t}/work-queue?${s}`);
  if (r.status === 403 || r.status === 404) return null;
  expect(r.status).toBe(200);
  return WorkQueuePage.parse(r.body).items;
};
const lookup = async (c: 'alice' | 'carol' | 'dave', conflictId: string) =>
  api.app
    .get(WorkQueueService)
    .item(
      { tenantId: tenant, userId: ids[c] ?? '' },
      c === 'alice' ? 'owner' : c === 'carol' ? 'admin' : 'member',
      'tracker_conflict',
      conflictId,
    );
/** Change both sides of the linked issue, then sync: the conflict this records. */
async function conflictOnBothSides(title: string) {
  const t = await task(ids.task ?? '');
  await dave
    .patch(`/v1/tasks/${t.id}`, { title: `${title} (platform)` }, ifm(t.version))
    .expect(200);
  touch(100, { title: `${title} (tracker)` });
  const r = await sync(ids.link ?? '');
  expect(r.outcome).toBe('conflict');
  if (!r.conflict) throw new Error('no conflict');
  return r.conflict;
}

beforeAll(async () => {
  gh.server = createServer((req, res) => {
    gh.calls += 1;
    const path = (req.url ?? '').split('?')[0] ?? '';
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString('utf8')));
    req.on('end', () => {
      const m = /^\/repos\/acme\/orders\/issues(?:\/(\d+))?$/.exec(path);
      if (!m) return reply(404, { message: 'Not Found' });
      const body = data ? (JSON.parse(data) as Partial<FakeIssue> & { labels?: string[] }) : {};
      if (req.method === 'POST' && !m[1]) {
        const i: FakeIssue = {
          number: gh.next++,
          title: body.title ?? '',
          body: body.body ?? null,
          state: 'open',
          state_reason: null,
          labels: body.labels ?? [],
          updated_at: tick(),
        };
        gh.issues.set(i.number, i);
        return reply(201, raw(i));
      }
      const i = m[1] ? gh.issues.get(Number(m[1])) : undefined;
      if (!i) return reply(404, { message: 'Not Found' });
      if (req.method === 'GET') return reply(200, raw(i));
      if (req.method === 'PATCH') {
        Object.assign(i, body, { updated_at: tick() });
        return reply(200, raw(i));
      }
      return reply(405, { message: 'Method Not Allowed' });
    });
  });
  await new Promise<void>((r) => gh.server?.listen(0, '127.0.0.1', r));
  gh.url = `http://127.0.0.1:${(gh.server.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    github: (token) => new GitHubRepositoryService(token, fetch, gh.url),
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'tracker-queue');
  bobTenant = await createTenant(bob, 'tracker-queue-other');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.ghVar = `${tenantSecretPrefix(tenant)}GH_TOKEN`;
  process.env[ids.ghVar] = 'test-only-token';
  ids.connection = (
    await alice
      .post(
        `/v1/companies/${p.company}/connections`,
        { displayName: 'GitHub', credentialRef: `env:${ids.ghVar}` },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE connections SET status = 'active', account_login = 'acme-bot', last_verified_at = now() WHERE id = $1`,
    [ids.connection],
  );
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.commerceApp}/repositories`,
        { url: 'https://github.com/acme/orders' },
        h,
      )
      .expect(201)
  ).body.id;
  await db.su.query(
    `UPDATE repositories SET connection_id = $2, verification_status = 'verified', source_system = 'github', observed_at = now() WHERE id = $1`,
    [ids.repo, ids.connection],
  );
  const t = Task.parse(
    (
      await dave
        .post(
          `/v1/projects/${p.commerceProject}/tasks`,
          { title: 'Add refunds', description: 'Refunds body' },
          h,
        )
        .expect(201)
    ).body,
  );
  ids.task = t.id;
  const l = TrackerLink.parse(
    (
      await dave
        .post(`/v1/tasks/${t.id}/tracker-link`, { repositoryId: ids.repo, createIssue: true }, h)
        .expect(201)
    ).body,
  );
  expect(l.conflictPolicy).toBe('manual');
  ids.link = l.id;
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
  await new Promise((r) => gh.server?.close(r));
  if (ids.ghVar) Reflect.deleteProperty(process.env, ids.ghVar);
});

describe('Issue sync conflicts in My Work (ADR-0158)', () => {
  it('both sides changed, synced twice: one item for owners and admins, none for members', async () => {
    const c = await conflictOnBothSides('Refunds');
    ids.first = c.id;
    // Syncing again answers the same stored conflict.
    expect((await sync(ids.link ?? '')).conflict?.id).toBe(c.id);
    const stored = (
      await db.su.query<{ at: Date }>(
        `SELECT detected_at AS at FROM tracker_conflicts WHERE id = $1`,
        [c.id],
      )
    ).rows[0];
    for (const who of [alice, carol]) {
      const items = await queue(who);
      expect(items).toHaveLength(1);
      expect(items?.[0]).toMatchObject({
        kind: 'tracker_conflict',
        record: { type: 'tracker_conflict', id: c.id, title: 'Refunds (platform)' },
        company: { id: p.company },
        project: { id: p.commerceProject },
        actor: { type: 'role', role: 'admin' },
        waitingSince: stored?.at.toISOString(),
        link: { resource: 'task', id: ids.task, tab: 'evidence', anchor: 'tracker_conflict' },
        tracker: {
          conflictId: c.id,
          conflictVersion: c.version,
          linkId: ids.link,
          taskId: ids.task,
          issueNumber: 100,
          issueUrl: 'https://github.com/acme/orders/issues/100',
          repository: 'acme/orders',
          reason: 'both_changed',
        },
      });
      const item = items?.[0];
      if (item)
        expect(queueLinkPath(tenant, item.link, item.record.id)).toBe(
          `/t/${tenant}/task/${ids.task}?tab=evidence#conflict-${c.id}`,
        );
      // The issue text (untrusted) is not in the item.
      expect(JSON.stringify(items)).not.toContain('(tracker)');
    }
    // An ordinary member cannot resolve, so it is not theirs; neither is it another tenant's.
    expect(await queue(dave)).toEqual([]);
    expect(await lookup('dave', c.id)).toBeNull();
    expect(await queue(bob, {}, bobTenant)).toEqual([]);
    expect(await queue(bob)).toBeNull();
  });

  it('the list and the one-record lookup agree; queue reads never call GitHub', async () => {
    const before = gh.calls;
    const [item] = (await queue(alice)) ?? [];
    expect(await lookup('alice', ids.first ?? '')).toEqual(item);
    expect(await lookup('carol', ids.first ?? '')).toMatchObject({ record: { id: ids.first } });
    const covered = await expectQueueParity(api, db, tenant, native.publicUrl);
    expect(covered.tracker_conflict).toBe(2);
    // The unfiltered queue holds it once, too.
    const all = WorkQueuePage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?limit=100`)
          .expect(200)
      ).body,
    ).items.filter((i) => i.kind === 'tracker_conflict');
    expect(all.map((i) => i.record.id)).toEqual([ids.first]);
    expect(gh.calls).toBe(before);
  });

  it('filters by company and project before paging', async () => {
    expect((await queue(alice, { project: p.commerceProject }))?.map((i) => i.record.id)).toEqual([
      ids.first,
    ]);
    expect(await queue(alice, { project: p.analyticsProject })).toEqual([]);
    expect((await queue(alice, { company: p.company }))?.map((i) => i.record.id)).toEqual([
      ids.first,
    ]);
    // A page of one carries the conflict, then nothing more.
    const page = WorkQueuePage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?kind=tracker_conflict&limit=1`)
          .expect(200)
      ).body,
    );
    expect(page.items.map((i) => i.record.id)).toEqual([ids.first]);
    expect(page.nextCursor).toBeNull();
  });

  it('a stale resolution is refused and leaves the item; resolving removes it at once', async () => {
    const [item] = (await queue(carol)) ?? [];
    const v = item?.tracker?.conflictVersion ?? 0;
    await dave
      .post(`/v1/tracker-conflicts/${ids.first}/resolve`, { side: 'platform' }, ifm(v))
      .expect(403);
    await carol
      .post(`/v1/tracker-conflicts/${ids.first}/resolve`, { side: 'platform' }, ifm(v + 3))
      .expect(412);
    expect((await queue(carol))?.map((i) => i.record.id)).toEqual([ids.first]);
    const done = TrackerConflict.parse(
      (
        await carol
          .post(`/v1/tracker-conflicts/${ids.first}/resolve`, { side: 'platform' }, ifm(v))
          .expect(200)
      ).body,
    );
    expect(done.status).toBe('resolved');
    expect(await queue(alice)).toEqual([]);
    expect(await queue(carol)).toEqual([]);
    expect(await lookup('alice', ids.first ?? '')).toBeNull();
  });

  it('a later conflict on the same link is its own item; the old one cannot resolve it', async () => {
    expect((await sync(ids.link ?? '')).outcome).toBe('in_sync');
    const c = await conflictOnBothSides('Refunds again');
    expect(c.id).not.toBe(ids.first);
    const items = (await queue(alice)) ?? [];
    expect(items.map((i) => i.record.id)).toEqual([c.id]);
    const first = (
      await db.su.query<{ at: Date }>(
        `SELECT detected_at AS at FROM tracker_conflicts WHERE id = $1`,
        [ids.first],
      )
    ).rows[0];
    expect(Date.parse(items[0]?.waitingSince ?? '')).toBeGreaterThan(first?.at.getTime() ?? 0);
    // The old item's conflict is resolved: resolving through it again is refused.
    await carol
      .post(`/v1/tracker-conflicts/${ids.first}/resolve`, { side: 'tracker' }, ifm(2))
      .expect(409);
    expect((await queue(alice))?.map((i) => i.record.id)).toEqual([c.id]);
    expect(await lookup('alice', ids.first ?? '')).toBeNull();
    expect(await lookup('alice', c.id)).toMatchObject({ record: { id: c.id } });
    // Another tenant's owner cannot resolve it (not found under their tenant).
    await bob
      .post(
        `/v1/tracker-conflicts/${c.id}/resolve`,
        { side: 'platform' },
        { 'X-Tenant-Id': bobTenant, 'If-Match': `"${c.version}"` },
      )
      .expect(404);
    expect((await queue(alice))?.map((i) => i.record.id)).toEqual([c.id]);
  });
});
