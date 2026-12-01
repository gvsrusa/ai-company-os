import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  Requirement,
  RequirementList,
  RequirementTrace,
  SearchPage,
  type SearchResult,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Requirements in the tenant search (ADR-0105). Real Keycloak users and PostgreSQL, RLS
 * untouched: an exact `REQ-n` finds that key in every project of the caller's tenant and ranks
 * ahead of statement matches; statements match literally; a superseded requirement is found only
 * by its exact key or id and is labelled; the 500-row list cap does not apply.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let bigProject: string;
let bobReq: Requirement;

const search = (c: ApiClient, query: string, t = tenant) =>
  c.at(native.publicUrl).get(`/v1/tenants/${t}/search?${query}`);
const ok = async (c: ApiClient, query: string, t = tenant) =>
  SearchPage.parse((await search(c, query, t).expect(200)).body);
const requirement = async (project: string, statement: string, c = alice, hh = h) =>
  Requirement.parse(
    (await c.post(`/v1/projects/${project}/requirements`, { statement }, hh).expect(201)).body,
  );
const reqs = (items: SearchResult[]) => items.filter((i) => i.kind === 'requirement');

let commerce1: Requirement;
let analytics1: Requirement;
let mentions: Requirement;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'req-search');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  bigProject = (
    await alice
      .post(`/v1/companies/${p.company}/projects`, { slug: 'big', name: 'Big backlog' }, h)
      .expect(201)
  ).body.id as string;

  // REQ-1 in two projects; a later statement (Commerce REQ-2) mentions REQ-1.
  commerce1 = await requirement(p.commerceProject, 'Checkout totals include tax');
  analytics1 = await requirement(p.analyticsProject, 'Dashboards load in two seconds');
  mentions = await requirement(p.commerceProject, 'Refines REQ-1 for refunds');

  bobTenant = await createTenant(bob, 'req-search-other');
  bh = { 'X-Tenant-Id': bobTenant };
  const company = (
    await bob
      .post(`/v1/tenants/${bobTenant}/companies`, { slug: 'other', name: 'Other' }, bh)
      .expect(201)
  ).body.id as string;
  const project = (
    await bob
      .post(`/v1/companies/${company}/projects`, { slug: 'theirs', name: 'Theirs' }, bh)
      .expect(201)
  ).body.id as string;
  bobReq = await requirement(project, 'Secret ledger export', bob, bh);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('finding requirements (ADR-0105)', () => {
  it('finds REQ-1 in every project, with project, company and lifecycle, ahead of statement matches', async () => {
    const page = await ok(alice, 'q=REQ-1&kind=requirement');
    const keyed = page.items.filter((i) => i.identifier === 'key');
    expect(keyed.map((i) => i.id).sort()).toEqual([commerce1.id, analytics1.id].sort());
    for (const hit of keyed) {
      const own = hit.id === commerce1.id ? commerce1 : analytics1;
      expect(hit).toMatchObject({
        kind: 'requirement',
        title: own.statement,
        match: 'exact',
        requirement: { key: 'REQ-1', status: 'draft' },
        context: {
          companyId: p.company,
          companyName: 'Acme',
          projectId: own.projectId,
          projectName: own.projectId === p.commerceProject ? 'Commerce' : 'Analytics',
        },
      });
    }
    // The statement that mentions REQ-1 comes after both keys, as a text match.
    expect(page.items.map((i) => i.id)).toEqual([...keyed.map((i) => i.id), mentions.id]);
    expect(page.items[2]).toMatchObject({ match: 'contains', identifier: null });
    // Case does not matter; REQ-10 is not REQ-1.
    expect((await ok(alice, 'q=req-1&kind=requirement')).items.map((i) => i.id)).toEqual(
      page.items.map((i) => i.id),
    );
  });

  it('orders ties deterministically: most recently changed, then id, the same on every call', async () => {
    const a = await ok(alice, 'q=REQ-1&kind=requirement');
    const b = await ok(alice, 'q=REQ-1&kind=requirement');
    expect(b.items.map((i) => i.id)).toEqual(a.items.map((i) => i.id));
    const keyed = a.items.filter((i) => i.identifier === 'key');
    const sorted = [...keyed].sort(
      (x, y) =>
        new Date(y.updatedAt).getTime() - new Date(x.updatedAt).getTime() || (x.id < y.id ? 1 : -1),
    );
    expect(keyed.map((i) => i.id)).toEqual(sorted.map((i) => i.id));
  });

  it('ranks a key ahead of every other kind in the mixed palette search', async () => {
    const mixed = await ok(alice, 'q=REQ-1');
    expect(mixed.items.slice(0, 2).every((i) => i.identifier === 'key')).toBe(true);
  });

  it('pages the key results with a cursor, without losing or repeating any', async () => {
    const first = await ok(alice, 'q=REQ-1&kind=requirement&limit=1');
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const seen = [...first.items.map((i) => i.id)];
    let page = first;
    while (page.nextCursor) {
      page = await ok(
        alice,
        `q=REQ-1&kind=requirement&limit=1&cursor=${encodeURIComponent(page.nextCursor)}`,
      );
      seen.push(...page.items.map((i) => i.id));
    }
    expect(seen).toEqual((await ok(alice, 'q=REQ-1&kind=requirement')).items.map((i) => i.id));
  });

  it('deep-links to a trace the caller may open: the result is that requirement, in its project', async () => {
    for (const who of [alice, carol]) {
      const hit = reqs((await ok(who, 'q=REQ-1&kind=requirement')).items).find(
        (i) => i.id === analytics1.id,
      )!;
      const tr = RequirementTrace.parse(
        (await who.get(`/v1/requirements/${hit.id}/trace`, h).expect(200)).body,
      );
      expect(tr.requirement).toMatchObject({ key: 'REQ-1', projectId: hit.context.projectId });
    }
  });

  it('matches % and _ in a statement literally', async () => {
    const literal = await requirement(p.commerceProject, 'Refund 100% of cart_total on failure');
    await requirement(p.commerceProject, 'Refund 1000 of cartXtotal on failure');
    const page = await ok(alice, `q=${encodeURIComponent('100% of cart_')}&kind=requirement`);
    expect(page.items.map((i) => i.id)).toEqual([literal.id]);
    expect(page.items[0]!.match).toBe('contains');
    expect((await ok(alice, 'q=%25%25&kind=requirement')).items).toEqual([]);
    expect((await ok(alice, 'q=__&kind=requirement')).items).toEqual([]);
  });

  it('finds a superseded requirement only by its exact id or key, and labels it', async () => {
    const old = await requirement(p.analyticsProject, 'Exports run nightly at midnight');
    await alice
      .post(
        `/v1/requirements/${old.id}/supersede`,
        { kind: 'drop', reason: 'No longer needed' },
        { ...h, 'If-Match': `"${old.version}"` },
      )
      .expect(200);
    const byId = await ok(alice, `q=${old.id}`);
    expect(byId.items).toEqual([
      expect.objectContaining({
        kind: 'requirement',
        id: old.id,
        match: 'exact',
        identifier: 'id',
        requirement: { key: old.key, status: 'superseded' },
      }),
    ]);
    const byKey = reqs((await ok(alice, `q=${old.key}&kind=requirement`)).items);
    expect(byKey.find((i) => i.id === old.id)).toMatchObject({
      identifier: 'key',
      requirement: { status: 'superseded' },
    });
    // Its statement no longer finds it.
    expect((await ok(alice, 'q=exports%20run%20nightly&kind=requirement')).items).toEqual([]);
    // Its trace stays open for historical references.
    await alice.get(`/v1/requirements/${old.id}/trace`, h).expect(200);
  });

  it('finds a requirement beyond the 500-row project list cap', async () => {
    const owner = (
      await db.su.query<{ created_by: string }>('SELECT created_by FROM requirements LIMIT 1')
    ).rows[0]!.created_by;
    // One INSERT per row so the key trigger numbers them REQ-1 … REQ-501 in this project.
    await db.su.query(
      `DO $$ BEGIN FOR i IN 1..501 LOOP
         INSERT INTO requirements (tenant_id, company_id, project_id, statement, created_by)
         VALUES ('${tenant}', '${p.company}', '${bigProject}', 'Bulk requirement ' || i, '${owner}');
       END LOOP; END $$`,
    );
    const listed = RequirementList.parse(
      (await alice.get(`/v1/projects/${bigProject}/requirements`, h).expect(200)).body,
    );
    expect(listed.items).toHaveLength(500);
    expect(listed.items.some((r) => r.key === 'REQ-501')).toBe(false);
    const page = await ok(alice, 'q=REQ-501&kind=requirement');
    expect(page.items).toEqual([
      expect.objectContaining({
        requirement: { key: 'REQ-501', status: 'draft' },
        title: 'Bulk requirement 501',
        context: expect.objectContaining({ projectId: bigProject, projectName: 'Big backlog' }),
      }),
    ]);
  });
});

describe('isolation (negative)', () => {
  it("never returns another tenant's requirement, by exact id, key or text, nor a cursor", async () => {
    for (const q of [bobReq.id, 'secret%20ledger']) {
      const page = await ok(alice, `q=${q}&kind=requirement&limit=1`);
      expect(page).toEqual({ items: [], nextCursor: null });
    }
    // Bob's tenant has one REQ-1, so a single-row page there has no next page signal from alice's.
    const theirs = await ok(bob, `q=${bobReq.id}`, bobTenant);
    expect(theirs.items.map((i) => i.id)).toEqual([bobReq.id]);
    const keys = await ok(bob, 'q=REQ-1&kind=requirement&limit=1', bobTenant);
    expect(keys).toEqual({ items: [expect.objectContaining({ id: bobReq.id })], nextCursor: null });
  });

  it('answers a non-member probing the tenant with the uniform 404, and its trace too', async () => {
    expect((await search(bob, 'q=REQ-1&kind=requirement').expect(404)).body.code).toBe('not_found');
    await bob.get(`/v1/requirements/${commerce1.id}/trace`, bh).expect(404);
  });
});
