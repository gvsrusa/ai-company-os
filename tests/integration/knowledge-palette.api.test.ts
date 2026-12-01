import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, KnowledgeItem, SearchPage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Company knowledge in the tenant search (ADR-0100): the command palette's `knowledge` kind,
 * under the knowledge store's own rules. Only current and stale items; restricted ones for owners
 * and admins only, filtered before ranking and paging; reauthorized when opened. Real Keycloak
 * users, real PostgreSQL, RLS untouched.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let globex: string;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;

type Item = ReturnType<typeof KnowledgeItem.parse>;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const record = async (
  company: string,
  body: Record<string, unknown>,
  who: ApiClient = alice,
  headers = h,
): Promise<Item> =>
  KnowledgeItem.parse(
    (
      await who
        .post(
          `/v1/companies/${company}/knowledge`,
          { kind: 'decision', body: 'Recorded for the search test.', ...body },
          headers,
        )
        .expect(201)
    ).body,
  );
const find = async (who: ApiClient, q: string, extra = '', t = tenant) =>
  SearchPage.parse(
    (
      await who
        .at(native.publicUrl)
        .get(`/v1/tenants/${t}/search?q=${encodeURIComponent(q)}${extra}`)
        .expect(200)
    ).body,
  );
const knowledgeIds = (r: ReturnType<typeof SearchPage.parse>) =>
  r.items.filter((i) => i.kind === 'knowledge').map((i) => i.id);
const open = (who: ApiClient, id: string, headers = h) => who.get(`/v1/knowledge/${id}`, headers);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'knowledge-palette');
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
  globex = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'globex', name: 'Globex' })
      .expect(201)
  ).body.id as string;
  bobTenant = await createTenant(bob, 'knowledge-palette-other');
  bh = { 'X-Tenant-Id': bobTenant };
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('finding knowledge from the palette', () => {
  it('tells same-titled decisions in two companies apart, and each opens its own item', async () => {
    const acme = await record(p.company, { title: 'Why we chose Postgres' });
    const glx = await record(globex, { title: 'Why we chose Postgres' });
    const r = await find(dave, 'why we chose postgres');
    const hits = r.items.filter((i) => i.kind === 'knowledge');
    expect(hits.map((i) => [i.id, i.context.companyId, i.context.companyName, i.match])).toEqual(
      expect.arrayContaining([
        [acme.id, p.company, 'Acme', 'exact'],
        [glx.id, globex, 'Globex', 'exact'],
      ]),
    );
    expect(hits).toHaveLength(2);
    for (const hit of hits) {
      expect(hit.knowledge).toMatchObject({
        kind: 'decision',
        provenance: { sourceType: 'human', sourceUri: null },
        freshness: { status: 'current', ageDays: 0, isExpired: false },
      });
      // Opening it (the item page's read) lands on that exact item in that company.
      const item = KnowledgeItem.parse((await open(dave, hit.id).expect(200)).body);
      expect([item.id, item.companyId]).toEqual([hit.id, hit.context.companyId]);
    }
    // Every other kind carries no knowledge block.
    const other = await find(alice, 'acme');
    expect(
      other.items.filter((i) => i.kind !== 'knowledge').every((i) => i.knowledge === null),
    ).toBe(true);
  });

  it('finds an item by its body text and names the project it is about', async () => {
    const item = await record(p.company, {
      kind: 'fact',
      title: 'Database topology',
      body: 'Logical replication feeds the reporting cluster.',
      scopeType: 'project',
      scopeId: p.commerceProject,
      sourceType: 'document',
      sourceUri: 'https://docs.example.test/topology',
    });
    const r = await find(dave, 'replication', '&kind=knowledge');
    expect(r.items).toEqual([
      expect.objectContaining({
        id: item.id,
        match: 'contains',
        context: expect.objectContaining({ companyId: p.company, projectName: 'Commerce' }),
        knowledge: expect.objectContaining({
          kind: 'fact',
          provenance: expect.objectContaining({
            sourceType: 'document',
            sourceUri: 'https://docs.example.test/topology',
          }),
        }),
      }),
    ]);
  });

  it('includes stale items, labelled stale', async () => {
    const item = await record(p.company, { title: 'Vendor shortlist' });
    await db.su.query(`UPDATE knowledge_items SET status = 'stale' WHERE id = $1`, [item.id]);
    const r = await find(dave, 'vendor shortlist', '&kind=knowledge');
    expect(r.items.map((i) => [i.id, i.knowledge?.freshness.status])).toEqual([[item.id, 'stale']]);
  });

  it('lets an auditor find knowledge it can read', async () => {
    expect(knowledgeIds(await find(carol, 'vendor shortlist')).length).toBe(1);
  });
});

describe('restricted knowledge', () => {
  let secret: Item;
  let open_: Item;

  beforeAll(async () => {
    // The strongest match (exact title) is restricted; a weaker prefix match is not.
    secret = await record(p.company, { title: 'Pricing strategy', classification: 'restricted' });
    open_ = await record(p.company, { title: 'Pricing strategy review notes' });
  });

  it('owners see the restricted match first; members never see it, its title or a page for it', async () => {
    const owner = await find(alice, 'pricing strategy', '&kind=knowledge');
    expect(owner.items.map((i) => [i.id, i.match])).toEqual([
      [secret.id, 'exact'],
      [open_.id, 'prefix'],
    ]);
    // A member: filtered before LIMIT, so one result and no further page hints at another.
    const member = await find(dave, 'pricing strategy', '&kind=knowledge&limit=1');
    expect(member.items.map((i) => i.id)).toEqual([open_.id]);
    expect(member.nextCursor).toBeNull();
    const all = await find(dave, 'pricing strategy');
    expect(JSON.stringify(all)).not.toContain(secret.id);
    expect(all.items.map((i) => i.title)).not.toContain('Pricing strategy');
  });

  it('an exact-id query by a member returns nothing, and opening it is 404', async () => {
    expect((await find(dave, secret.id)).items).toEqual([]);
    expect((await find(carol, secret.id)).items).toEqual([]);
    await open(dave, secret.id).expect(404);
    expect(knowledgeIds(await find(alice, secret.id))).toEqual([secret.id]);
  });
});

describe('items that change between searching and opening', () => {
  it('an invalidated item drops out of results, even by id; opening it shows it invalidated', async () => {
    const item = await record(p.company, { title: 'Use the legacy payment gateway' });
    expect(knowledgeIds(await find(dave, 'legacy payment gateway'))).toEqual([item.id]);
    await alice
      .post(`/v1/knowledge/${item.id}/invalidate`, { reason: 'Gateway retired' }, ifm(item.version))
      .expect(200);
    const opened = KnowledgeItem.parse((await open(dave, item.id).expect(200)).body);
    expect(opened.freshness.status).toBe('invalidated');
    expect(opened.invalidation?.reason).toBe('Gateway retired');
    expect(knowledgeIds(await find(dave, 'legacy payment gateway'))).toEqual([]);
    expect(knowledgeIds(await find(dave, item.id))).toEqual([]);
  });

  it('a superseded item is replaced by its newer version; opening the old one points to it', async () => {
    const v1 = await record(p.company, { title: 'Release cadence' });
    expect(knowledgeIds(await find(dave, 'release cadence'))).toEqual([v1.id]);
    const v2 = KnowledgeItem.parse(
      (
        await alice
          .patch(`/v1/knowledge/${v1.id}`, { body: 'Weekly, on Tuesdays.' }, ifm(v1.version))
          .expect(200)
      ).body,
    );
    const old = KnowledgeItem.parse((await open(dave, v1.id).expect(200)).body);
    expect([old.freshness.status, old.supersededBy]).toEqual(['superseded', v2.id]);
    expect(knowledgeIds(await find(dave, 'release cadence'))).toEqual([v2.id]);
  });

  it('a restriction is rechecked when opening: a member cannot open an item now restricted', async () => {
    const v1 = await record(p.company, { title: 'Hiring plan' });
    expect(knowledgeIds(await find(dave, 'hiring plan'))).toEqual([v1.id]);
    const v2 = KnowledgeItem.parse(
      (
        await alice
          .patch(`/v1/knowledge/${v1.id}`, { classification: 'restricted' }, ifm(v1.version))
          .expect(200)
      ).body,
    );
    await open(dave, v2.id).expect(404);
    expect(knowledgeIds(await find(dave, 'hiring plan'))).toEqual([]);
  });
});

describe('tenant isolation', () => {
  it('another tenant’s knowledge never appears, by title or by exact id', async () => {
    const bc = (
      await bob.post(`/v1/tenants/${bobTenant}/companies`, { slug: 'bco', name: 'B' }).expect(201)
    ).body.id as string;
    const theirs = await record(bc, { title: 'Why we chose Postgres' }, bob, bh);
    const mine = await find(alice, 'why we chose postgres', '&kind=knowledge');
    expect(mine.items.map((i) => i.id)).not.toContain(theirs.id);
    expect((await find(alice, theirs.id)).items).toEqual([]);
    await open(alice, theirs.id).expect(404);
    // And the other way round: bob sees only his own, and this tenant does not exist for him.
    expect(knowledgeIds(await find(bob, 'why we chose postgres', '', bobTenant))).toEqual([
      theirs.id,
    ]);
    await bob.at(native.publicUrl).get(`/v1/tenants/${tenant}/search?q=postgres`).expect(404);
  });
});
