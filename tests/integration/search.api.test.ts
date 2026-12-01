import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, SearchPage, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Tenant search for the command palette (ADR-0052). Real Keycloak users, real PostgreSQL, RLS
 * untouched: results come only from the caller's tenant, ranked exact → prefix → contains.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of a different tenant
let p: Portfolio;
let h: Record<string, string>;
let tenant: string;
let bobTenant: string;
let bobTask: string;
let carolId: string;

const search = (c: ApiClient, query: string, t = tenant) =>
  c.at(native.publicUrl).get(`/v1/tenants/${t}/search?${query}`);
const ok = async (c: ApiClient, query: string) =>
  SearchPage.parse((await search(c, query).expect(200)).body);
const task = async (title: string, project = p.commerceProject) =>
  Task.parse((await alice.post(`/v1/projects/${project}/tasks`, { title }, h).expect(201)).body);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'search-tenant');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  carolId = (await carol.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };

  bobTenant = await createTenant(bob, 'search-other');
  const bh = { 'X-Tenant-Id': bobTenant };
  const company = (
    await bob
      .post(`/v1/tenants/${bobTenant}/companies`, { slug: 'other', name: 'Other' })
      .expect(201)
  ).body.id as string;
  const project = (
    await bob
      .post(`/v1/companies/${company}/projects`, { slug: 'theirs', name: 'Theirs' }, bh)
      .expect(201)
  ).body.id as string;
  bobTask = (
    await bob
      .post(`/v1/projects/${project}/tasks`, { title: 'Refund ledger secret' }, bh)
      .expect(201)
  ).body.id as string;
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('finding records', () => {
  it('finds a task by a title substring, with its company and project names', async () => {
    const t = await task('Wire the refund ledger export');
    const page = await ok(alice, 'q=ledger%20exp');
    const hit = page.items.find((i) => i.id === t.id);
    expect(hit).toMatchObject({
      kind: 'task',
      title: 'Wire the refund ledger export',
      match: 'contains',
      context: {
        companyId: p.company,
        companyName: 'Acme',
        projectId: p.commerceProject,
        projectName: 'Commerce',
      },
    });
  });

  it('finds every seeded kind by name: company, project, application, interface', async () => {
    expect((await ok(alice, 'q=acme')).items).toContainEqual(
      expect.objectContaining({ kind: 'company', id: p.company, match: 'exact' }),
    );
    expect((await ok(alice, 'q=analytics')).items.map((i) => [i.kind, i.id])).toEqual(
      expect.arrayContaining([
        ['project', p.analyticsProject],
        ['application', p.analyticsApp],
      ]),
    );
    const iface = (await ok(alice, 'q=orders%20api&kind=interface')).items;
    expect(iface).toEqual([
      expect.objectContaining({
        id: p.ordersInterface,
        context: expect.objectContaining({ applicationId: p.commerceApp }),
      }),
    ]);
  });

  it('finds an objective by title', async () => {
    const o = (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Grow ARR' }, h)
        .expect(201)
    ).body.id as string;
    expect((await ok(alice, 'q=grow&kind=objective')).items.map((i) => i.id)).toEqual([o]);
  });

  it('ranks exact before prefix before substring, then most recent', async () => {
    const contains = await task('Zeta quokka');
    const exact = await task('Quokka');
    const prefixOld = await task('Quokka export');
    const prefixNew = await task('Quokka import');
    const page = await ok(alice, 'q=QUOKKA&kind=task');
    expect(page.items.map((i) => [i.id, i.match])).toEqual([
      [exact.id, 'exact'],
      [prefixNew.id, 'prefix'],
      [prefixOld.id, 'prefix'],
      [contains.id, 'contains'],
    ]);
  });

  it('returns a record directly by its exact id', async () => {
    const t = await task('Something unrelated');
    const page = await ok(alice, `q=${t.id.toUpperCase()}`);
    expect(page.items).toEqual([
      expect.objectContaining({ kind: 'task', id: t.id, match: 'exact' }),
    ]);
  });

  it('matches LIKE metacharacters literally', async () => {
    await task('Discount 100% off');
    expect((await ok(alice, 'q=0%25%20o&kind=task')).items.map((i) => i.title)).toEqual([
      'Discount 100% off',
    ]);
    expect((await ok(alice, 'q=%25%25&kind=task')).items).toEqual([]);
    expect((await ok(alice, 'q=__&kind=task')).items).toEqual([]);
  });

  it('lets an auditor search (read-only roles see what their pages show)', async () => {
    expect((await ok(carol, 'q=acme')).items.length).toBeGreaterThan(0);
  });
});

describe('caps and paging', () => {
  it('caps each kind when no kind is given, and pages one kind with a cursor', async () => {
    const made = new Set<string>();
    for (let n = 0; n < 8; n += 1) made.add((await task(`Wombat ${n}`)).id);
    const mixed = await ok(alice, 'q=wombat');
    expect(mixed.items.filter((i) => i.kind === 'task')).toHaveLength(5);
    expect(mixed.nextCursor).toBeNull();

    const seen: string[] = [];
    let page = await ok(alice, 'q=wombat&kind=task&limit=3');
    const path = `/v1/tenants/${tenant}/search?q=wombat&kind=task&limit=3`;
    const legacy = await alice.get(path).expect(200);
    expect(legacy.body).toEqual(page);
    const continued = `${path}&cursor=${encodeURIComponent(page.nextCursor!)}`;
    expect((await alice.at(native.publicUrl).get(continued).expect(200)).body).toEqual(
      (await alice.get(continued).expect(200)).body,
    );
    seen.push(...page.items.map((i) => i.id));
    expect(page.items).toHaveLength(3);
    while (page.nextCursor) {
      page = await ok(
        alice,
        `q=wombat&kind=task&limit=3&cursor=${encodeURIComponent(page.nextCursor)}`,
      );
      seen.push(...page.items.map((i) => i.id));
    }
    expect(new Set(seen)).toEqual(made);
    expect(seen).toHaveLength(8);
  });

  it('refuses a cursor bound to another query, a tampered one, or one without a kind', async () => {
    const page = await ok(alice, 'q=wombat&kind=task&limit=3');
    const c = encodeURIComponent(page.nextCursor!);
    const other = await search(alice, `q=wombats&kind=task&limit=3&cursor=${c}`).expect(400);
    expect(other.body.code).toBe('invalid_cursor');
    const kind = await search(alice, `q=wombat&kind=project&limit=3&cursor=${c}`).expect(400);
    expect(kind.body.code).toBe('invalid_cursor');
    const bare = await search(alice, `q=wombat&cursor=${c}`).expect(400);
    expect(bare.body.code).toBe('validation_failed');
    await search(alice, `q=wombat&kind=task&cursor=${c}x`).expect(400);
  });
});

describe('isolation and access (negative)', () => {
  it("never returns another tenant's records, by text or by exact id", async () => {
    expect((await ok(alice, 'q=refund%20ledger%20secret')).items).toEqual([]);
    expect((await ok(alice, `q=${bobTask}`)).items).toEqual([]);
    // Bob sees his own record, so the probe above is meaningful.
    const own = SearchPage.parse((await search(bob, `q=${bobTask}`, bobTenant).expect(200)).body);
    expect(own.items.map((i) => i.id)).toEqual([bobTask]);
  });

  it('answers a non-member probing another tenant with the uniform 404', async () => {
    const r = await search(bob, 'q=acme').expect(404);
    expect(r.body.code).toBe('not_found');
  });

  it('refuses a suspended member with the uniform 404', async () => {
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE tenant_id = $1 AND user_id = $2`,
      [tenant, carolId],
    );
    try {
      const r = await search(carol, 'q=acme').expect(404);
      expect(r.body.code).toBe('not_found');
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE tenant_id = $1 AND user_id = $2`,
        [tenant, carolId],
      );
    }
  });

  it('requires authentication', async () => {
    await api.anon.at(native.publicUrl).get(`/v1/tenants/${tenant}/search?q=acme`).expect(401);
  });
});

describe('validation', () => {
  it.each([
    ['q missing', ''],
    ['q too short', 'q=a'],
    ['q only spaces', 'q=%20%20%20'],
    ['q too long', `q=${'x'.repeat(201)}`],
    ['limit above 25', 'q=acme&limit=26'],
    ['limit zero', 'q=acme&limit=0'],
    ['unknown kind', 'q=acme&kind=secret'],
    ['unknown parameter', 'q=acme&tenantId=x'],
  ])('rejects %s with 400 validation_failed', async (_name, query) => {
    const r = await search(alice, query).expect(400);
    expect(r.body.code).toBe('validation_failed');
  });

  it('accepts exactly 200 characters and a limit of 25', async () => {
    await search(alice, `q=${'x'.repeat(200)}&limit=25`).expect(200);
  });
});
