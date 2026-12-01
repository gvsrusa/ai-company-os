import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, Task, TaskDependencyCandidatePage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * The dependency picker (ADR-0100): tasks a task may wait for, searched across every project of
 * its company and paged, with the dependency command re-checking scope, state, duplicates and
 * cycles on submit. Real Keycloak users and PostgreSQL; RLS untouched.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let rustAlice: ApiClient;
let alice: ApiClient; // owner
let dave: ApiClient; // member (a second session)
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let otherCompanyTask: string;
let bobTask: string;

type T = ReturnType<typeof Task.parse>;
const task = async (title: string, project = p.commerceProject): Promise<T> =>
  Task.parse((await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);
const candidates = (taskId: string, query = '', who: ApiClient = alice, headers = h) =>
  who.get(`/v1/tasks/${taskId}/dependency-candidates${query}`, headers);
const page = async (taskId: string, query = '', who: ApiClient = alice) =>
  TaskDependencyCandidatePage.parse((await candidates(taskId, query, who).expect(200)).body);
const dep = (from: string, to: string, who: ApiClient = alice, headers = h) =>
  who.post(`/v1/tasks/${from}/dependencies`, { dependsOnTaskId: to, reason: 'needs it' }, headers);
const qs = (q: string) => `?q=${encodeURIComponent(q)}`;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db);
  native = await startNative(db.runtimeUrl);
  rustAlice = client(native.publicUrl, 'alice@alpha.test');
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  const tenant = await createTenant(alice, 'dep-picker');
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  // Another company of the same tenant.
  const other = await seedPortfolio(alice, tenant, 'globex');
  otherCompanyTask = (await task('Shared title', other.commerceProject)).id;
  // Another tenant.
  const bobTenant = await createTenant(bob, 'dep-picker-other');
  bh = { 'X-Tenant-Id': bobTenant };
  const bc = (
    await bob.post(`/v1/tenants/${bobTenant}/companies`, { slug: 'bco', name: 'B' }).expect(201)
  ).body.id as string;
  const bp = (
    await bob.post(`/v1/companies/${bc}/projects`, { slug: 'bproj', name: 'BP' }, bh).expect(201)
  ).body.id as string;
  bobTask = (await bob.post(`/v1/projects/${bp}/tasks`, { title: 'Shared title' }, bh).expect(201))
    .body.id as string;
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('finding a task to wait for', () => {
  let oldest: T;
  let source: T;

  beforeAll(async () => {
    // The oldest task sits behind 105 newer ones: past the old 100-task select.
    oldest = await task('Foundation schema');
    for (let i = 0; i < 105; i += 15)
      await Promise.all(
        Array.from({ length: 15 }, (_, j) => task(`Filler ${String(i + j).padStart(3, '0')}`)),
      );
    source = await task('Checkout flow');
  });

  it('pages through the whole company, newest first, and reaches a task beyond the first 100', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = `?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const [rust, firstApiResponse] = await Promise.all(
        [rustAlice, alice].map((who) => candidates(source.id, query, who).expect(200)),
      );
      expect(rust.text).toEqual(firstApiResponse.text);
      expect(rust.headers.etag).toEqual(firstApiResponse.headers.etag);
      const r = TaskDependencyCandidatePage.parse((pages % 2 === 0 ? rust : firstApiResponse).body);
      seen.push(...r.items.map((i) => i.id));
      cursor = r.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).not.toContain(source.id);
    expect(seen.indexOf(oldest.id)).toBeGreaterThanOrEqual(100);
    // The other company's task is never offered.
    expect(seen).not.toContain(otherCompanyTask);
  });

  it('finds the old task by title words and by its exact id, then adds it', async () => {
    const byWords = await page(source.id, qs('schema FOUNDATION'));
    expect(byWords.items.map((i) => i.id)).toEqual([oldest.id]);
    expect(byWords.items[0]).toMatchObject({
      title: 'Foundation schema',
      state: 'proposed',
      projectId: p.commerceProject,
      projectName: 'Commerce',
      sameProject: true,
    });
    const byId = await page(source.id, qs(oldest.id.toUpperCase()));
    expect(byId.items.map((i) => i.id)).toEqual([oldest.id]);
    const key = 'dep-picker-replay-0001';
    const added = await dep(source.id, oldest.id, rustAlice)
      .set('Idempotency-Key', key)
      .expect(201);
    const replay = await dep(source.id, oldest.id, alice).set('Idempotency-Key', key).expect(201);
    expect(replay.body).toEqual(added.body);
    // An existing edge is no longer offered.
    expect((await page(source.id, qs(oldest.id))).items).toEqual([]);
  });

  it('offers a task of a sibling project and tells identical titles apart by project', async () => {
    const here = await task('Shared title');
    const there = await task('Shared title', p.analyticsProject);
    const r = await page(source.id, qs('shared title'));
    expect(r.items.map((i) => [i.id, i.projectName, i.sameProject])).toEqual([
      [there.id, 'Analytics', false],
      [here.id, 'Commerce', true],
    ]);
    await dep(source.id, there.id).expect(201);
    expect((await page(source.id, qs('shared title'))).items.map((i) => i.id)).toEqual([here.id]);
  });

  it('matches literal wildcard characters and returns the same query and body validation errors', async () => {
    const literal = await task('Margin 20% item_a\\b');
    for (const query of [qs('%'), qs('_'), qs('\\'), qs('\uFEFF20% item_'), qs(literal.id)]) {
      const [a, b] = await Promise.all(
        [rustAlice, alice].map((who) => page(source.id, query, who)),
      );
      expect(a).toEqual(b);
      expect(a.items.map((item) => item.id)).toEqual([literal.id]);
    }
    const unicodeQuery = qs('🔍'.repeat(200));
    for (const who of [rustAlice, alice])
      await candidates(source.id, unicodeQuery, who).expect(200);
    for (const query of ['?q=a&q=b&limit=51&unknown=1', '?cursor=&limit=0', qs('🔍'.repeat(201))]) {
      const [a, b] = await Promise.all(
        [rustAlice, alice].map((who) => candidates(source.id, query, who)),
      );
      expect([a.status, b.status], query.slice(0, 24)).toEqual([400, 400]);
      expect(a.body.errors).toEqual(b.body.errors);
    }
    for (const body of [
      {},
      { dependsOnTaskId: 'bad', reason: ' ', extra: true },
      { dependsOnTaskId: 'FFFFFFFF-FFFF-FFFF-FFFF-FFFFFFFFFFFF', reason: 'test' },
    ]) {
      const [a, b] = await Promise.all(
        [rustAlice, alice].map((who) =>
          who.post(`/v1/tasks/${source.id}/dependencies`, body, h).expect(400),
        ),
      );
      expect(a.body.errors).toEqual(b.body.errors);
    }
  });

  it('never offers a task of another company or tenant, even by exact id; adding them is 404', async () => {
    expect((await page(source.id, qs(otherCompanyTask))).items).toEqual([]);
    expect((await page(source.id, qs(bobTask))).items).toEqual([]);
    await dep(source.id, otherCompanyTask, rustAlice).expect(404);
    await dep(source.id, bobTask, rustAlice).expect(404);
  });

  it('rejects a cycle that appeared after the picker offered the task', async () => {
    const x = await task('Payment provider');
    expect((await page(source.id, qs('payment provider'))).items.map((i) => i.id)).toEqual([x.id]);
    // Meanwhile, another session makes x wait for the source (through an intermediate task).
    const mid = await task('Payment middle');
    await dep(x.id, mid.id, dave).expect(201);
    await dep(mid.id, source.id, dave).expect(201);
    // The submit from the open picker is refused; a fresh search no longer offers x.
    expect((await dep(source.id, x.id, rustAlice).expect(409)).body.detail).toMatch(/cycle/i);
    expect((await page(source.id, qs('payment'), rustAlice)).items).toEqual([]);
  });

  it('rejects an edge another session added after the picker opened', async () => {
    const y = await task('Tax rules');
    expect((await page(source.id, qs('tax rules'))).items.map((i) => i.id)).toEqual([y.id]);
    await dep(source.id, y.id, dave).set('Idempotency-Key', 'dep-picker-dave-0001').expect(201);
    expect(
      (
        await dep(source.id, y.id, rustAlice)
          .set('Idempotency-Key', 'dep-picker-alice-0001')
          .expect(409)
      ).body.detail,
    ).toMatch(/already exists/i);
  });

  it('binds the cursor to the source task and the query', async () => {
    const first = await page(source.id, '?limit=5');
    expect(first.nextCursor).not.toBeNull();
    const cursor = encodeURIComponent(first.nextCursor ?? '');
    await candidates(source.id, `?limit=5&q=filler&cursor=${cursor}`).expect(400);
    await candidates(oldest.id, `?limit=5&cursor=${cursor}`).expect(400);
    await candidates(source.id, `?limit=5&cursor=${cursor}`).expect(200);
  });
});

describe('who may search and when', () => {
  it('a closed task gains no dependency: the picker and the command both refuse', async () => {
    const closed = await task('Retired idea');
    const target = await task('Something else');
    await alice
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${closed.id}/transitions`,
        { to: 'cancelled', reason: 'dropped' },
        { ...h, 'If-Match': `"${closed.version}"` },
      )
      .expect(200);
    expect((await candidates(closed.id).expect(409)).body.code).toBe('conflict');
    expect((await dep(closed.id, target.id).expect(409)).body.detail).toMatch(/cancelled/);
  });

  it('needs task.write in the tenant; other tenants see nothing', async () => {
    const t = await task('Role check');
    await candidates(t.id, '', carol).expect(403);
    expect((await page(t.id, '', dave)).items.length).toBeGreaterThan(0);
    await candidates(t.id, '', bob, bh).expect(404);
    await candidates(bobTask, '').expect(404);
    await candidates('not-a-uuid').expect(400);
    await candidates(t.id, '?limit=500').expect(400);
    await candidates(t.id, '?tenantId=x').expect(400);
  });
});
