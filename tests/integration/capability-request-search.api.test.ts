import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CapabilityRequest, InvitationCreated, SearchPage } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0134: the tenant and project search find cross-team capability requests by exact id,
 * title (exact → prefix → contains) and requested outcome (after every title match), one row per
 * request, with its state and both project names, opening the request's own page. A project
 * scope keeps to requests whose recorded requester or provider project is that project, before
 * ranking and the per-kind cap. LIKE metacharacters are literal; closed and consolidated requests
 * keep their own identity. Real Keycloak users, real PostgreSQL + RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner: provider-side decisions
let dave: ApiClient; // member: requests
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let bp: Portfolio;
let tenant: string;
let bobTenant: string;
let opsProject: string;
let opsApp: string;
const ids: Record<string, string> = {};
const PHRASE = 'ledger reconciliation hook';

const h = () => ({ 'X-Tenant-Id': tenant });
const search = (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  c
    .at(native.publicUrl)
    .get(`/v1/tenants/${t}/search?${new URLSearchParams({ q, limit: '25', ...extra })}`, {
      'X-Tenant-Id': t,
    });
const ok = async (c: ApiClient, q: string, extra: Record<string, string> = {}, t = tenant) =>
  SearchPage.parse((await search(c, q, extra, t).expect(200)).body);
const requests = (page: SearchPage) => page.items.filter((i) => i.kind === 'capability_request');
const idsOf = (page: SearchPage) => requests(page).map((i) => i.id);

async function request(
  who: ApiClient,
  body: { title: string; requestedOutcome: string },
  from: { project: string; app: string } = { project: p.analyticsProject, app: p.analyticsApp },
  t = tenant,
  portfolio = p,
) {
  const r = await who.post(
    `/v1/companies/${portfolio.company}/capability-requests`,
    {
      requesterProjectId: from.project,
      consumerApplicationId: from.app,
      providerApplicationId: portfolio.commerceApp,
      acceptanceCriteria: ['It works'],
      inspectedVersionIds: [portfolio.ordersV1],
      gapEvidence: 'Not in 1.0.0.',
      targetEnvironment: 'staging',
      dataClassification: 'internal',
      ...body,
    },
    { 'X-Tenant-Id': t },
  );
  if (r.status !== 201) throw new Error(`request ${r.status} ${JSON.stringify(r.body)}`);
  return CapabilityRequest.parse(r.body);
}
async function act(who: ApiClient, id: string, action: string) {
  const cur = CapabilityRequest.parse(
    (await who.get(`/v1/capability-requests/${id}`, h()).expect(200)).body,
  );
  return CapabilityRequest.parse(
    (
      await who
        .post(
          `/v1/capability-requests/${id}/actions`,
          { action, reason: `${action} step` },
          { ...h(), 'If-Match': `"${cur.version}"` },
        )
        .expect(200)
    ).body,
  );
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'capability-search');
  bobTenant = await createTenant(bob, 'capability-search-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'member' }).expect(201)).body,
  );
  await dave.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  bp = await seedPortfolio(bob, bobTenant, 'other');
  opsProject = (
    await alice
      .post(`/v1/companies/${p.company}/projects`, { slug: 'ops', name: 'Operations' }, h())
      .expect(201)
  ).body.id as string;
  const product = (
    await alice
      .post(`/v1/companies/${p.company}/products`, { slug: 'ops', name: 'Ops' }, h())
      .expect(201)
  ).body.id as string;
  opsApp = (
    await alice
      .post(
        `/v1/companies/${p.company}/applications`,
        {
          slug: 'ops-console',
          name: 'Ops Console',
          productId: product,
          owningProjectId: opsProject,
        },
        h(),
      )
      .expect(201)
  ).body.id as string;

  // The phrase only in the requested outcome (analytics → commerce).
  ids.outcome = (
    await request(dave, {
      title: 'Refund totals per order',
      requestedOutcome: `Expose a ${PHRASE} so finance can match refunds nightly.`,
    })
  ).id;
  // An exact title on the same words outranks the outcome match.
  ids.titled = (
    await request(dave, { title: 'Ledger reconciliation hook', requestedOutcome: 'Plain words.' })
  ).id;
  // Title and outcome both match: one row, as a title match.
  ids.both = (
    await request(dave, {
      title: 'Webhook retries for payouts',
      requestedOutcome: 'Webhook retries back off and webhook retries are capped.',
    })
  ).id;
  // Two requests with identical titles stay two results.
  ids.same1 = (await request(dave, { title: 'Order export', requestedOutcome: 'CSV.' })).id;
  ids.same2 = (await request(dave, { title: 'Order export', requestedOutcome: 'JSON.' })).id;
  // LIKE metacharacters are literal.
  ids.percent = (
    await request(dave, { title: 'Discount 100% cap', requestedOutcome: 'Codes like A_B work.' })
  ).id;
  ids.decoy = (
    await request(dave, { title: 'Discount 1000 cap', requestedOutcome: 'Codes like AxB work.' })
  ).id;
  // A closed one (cancelled by its requester).
  ids.closed = (
    await request(dave, { title: 'Archived tax feed', requestedOutcome: 'Tax rates per region.' })
  ).id;
  await act(dave, ids.closed, 'cancel');
  // A consolidated one: its primary is accepted by the provider.
  ids.primary = (
    await request(dave, { title: 'Customer tiers primary', requestedOutcome: 'Tier field.' })
  ).id;
  await act(alice, ids.primary, 'triage');
  const primary = await act(alice, ids.primary, 'accept');
  const second = await request(dave, {
    title: 'Customer tiers follower',
    requestedOutcome: 'Tier field for loyalty.',
  });
  ids.follower = second.id;
  await alice
    .post(
      `/v1/capability-requests/${second.id}/consolidate`,
      { intoRequestId: primary.id, reason: 'Same field' },
      { ...h(), 'If-Match': `"${second.version}"` },
    )
    .expect(200);
  // Six exact-title "Payout schedule" requests between ops and commerce, and one analytics →
  // commerce request with the words only in its outcome: below the cap unless scoped.
  for (let i = 0; i < 6; i += 1)
    ids[`payout${i}`] = (
      await request(
        dave,
        { title: 'Payout schedule', requestedOutcome: `Batch ${i}.` },
        { project: opsProject, app: opsApp },
      )
    ).id;
  ids.payoutOutcome = (
    await request(dave, {
      title: 'Merchant statements',
      requestedOutcome: 'Statements list the payout schedule per merchant.',
    })
  ).id;
  // The identical phrase in another tenant.
  ids.other = (
    await request(
      bob,
      { title: 'Their refunds', requestedOutcome: `Their ${PHRASE}.` },
      { project: bp.analyticsProject, app: bp.analyticsApp },
      bobTenant,
      bp,
    )
  ).id;
}, 180_000);
afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('finding a capability request (ADR-0134)', () => {
  it('finds a request by words only its outcome holds, with its state, both projects and an excerpt', async () => {
    const page = await ok(alice, 'reconciliation hook');
    const found = requests(page);
    expect(found.map((i) => [i.id, i.match])).toEqual([
      [ids.titled, 'contains'],
      [ids.outcome, 'outcome'],
    ]);
    expect(found[1]).toMatchObject({
      kind: 'capability_request',
      title: 'Refund totals per order',
      identifier: null,
      context: { companyId: p.company, projectId: p.analyticsProject, projectName: 'Analytics' },
      capabilityRequest: {
        state: 'submitted',
        requesterProjectId: p.analyticsProject,
        requesterProjectName: 'Analytics',
        providerProjectId: p.commerceProject,
        providerProjectName: 'Commerce',
        consolidatedIntoId: null,
        field: 'requested_outcome',
        excerpt: `Expose a ${PHRASE} so finance can match refunds nightly.`,
      },
      taskMatch: null,
    });
    expect(found[0]!.capabilityRequest).toMatchObject({ field: 'title', excerpt: null });
    // An exact title ranks above an outcome match.
    expect(requests(await ok(alice, PHRASE)).map((i) => [i.id, i.match])).toEqual([
      [ids.titled, 'exact'],
      [ids.outcome, 'outcome'],
    ]);
  });

  it('finds it from either participating project, never from an unrelated one or another tenant', async () => {
    for (const projectId of [p.analyticsProject, p.commerceProject])
      expect(idsOf(await ok(alice, 'match refunds nightly', { projectId }))).toEqual([ids.outcome]);
    for (const projectId of [p.analyticsProject, p.commerceProject])
      expect(
        idsOf(await ok(alice, 'match refunds nightly', { projectId, kind: 'capability_request' })),
      ).toEqual([ids.outcome]);
    expect(idsOf(await ok(alice, 'match refunds nightly', { projectId: opsProject }))).toEqual([]);
    // Another tenant: never seen, by text or id, and their project is not found.
    expect(idsOf(await ok(alice, PHRASE)).includes(ids.other!)).toBe(false);
    expect(idsOf(await ok(alice, ids.other!))).toEqual([]);
    expect(idsOf(await ok(bob, PHRASE, {}, bobTenant))).toEqual([ids.other]);
    expect(idsOf(await ok(bob, ids.outcome!, {}, bobTenant))).toEqual([]);
    await search(alice, PHRASE, { projectId: bp.analyticsProject }).expect(404);
    await search(bob, PHRASE, {}, tenant).expect((r) => expect([403, 404]).toContain(r.status));
  });

  it('applies the project before ranking and the per-kind cap', async () => {
    // Unscoped: six exact titles fill the cap; the outcome-only match is cut.
    const all = idsOf(await ok(alice, 'payout schedule'));
    expect(all).toHaveLength(5);
    expect(all).not.toContain(ids.payoutOutcome);
    // Scoped to the requester's project: the outcome match is found, nothing from ops.
    const scoped = await ok(alice, 'payout schedule', { projectId: p.analyticsProject });
    expect(requests(scoped).map((i) => [i.id, i.match])).toEqual([[ids.payoutOutcome, 'outcome']]);
    // Scoped to ops: its own (capped), never the analytics → commerce request.
    const ops = idsOf(await ok(alice, 'payout schedule', { projectId: opsProject }));
    expect(ops).toHaveLength(5);
    expect(ops).not.toContain(ids.payoutOutcome);
    const page = idsOf(
      await ok(alice, 'payout schedule', { projectId: opsProject, kind: 'capability_request' }),
    );
    expect(page.sort()).toEqual([0, 1, 2, 3, 4, 5].map((i) => ids[`payout${i}`]).sort());
  });

  it('one row per request when title and outcome both match; identical titles stay apart', async () => {
    expect(requests(await ok(alice, 'webhook retries')).map((i) => [i.id, i.match])).toEqual([
      [ids.both, 'prefix'],
    ]);
    expect(idsOf(await ok(alice, 'Order export')).sort()).toEqual([ids.same1, ids.same2].sort());
  });

  it('treats % and _ literally', async () => {
    expect(idsOf(await ok(alice, '100%'))).toEqual([ids.percent]);
    expect(idsOf(await ok(alice, 'A_B'))).toEqual([ids.percent]);
  });

  it('finds closed and consolidated requests, each as itself', async () => {
    const closed = requests(await ok(alice, 'Archived tax feed'));
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({
      id: ids.closed,
      match: 'exact',
      capabilityRequest: { state: 'cancelled' },
    });
    const tiers = requests(await ok(alice, 'Customer tiers'));
    expect(tiers.map((i) => i.id).sort()).toEqual([ids.primary, ids.follower].sort());
    expect(tiers.find((i) => i.id === ids.follower)!.capabilityRequest).toMatchObject({
      consolidatedIntoId: ids.primary,
    });
    expect(tiers.find((i) => i.id === ids.primary)!.capabilityRequest).toMatchObject({
      consolidatedIntoId: null,
      state: 'accepted',
    });
  });

  it('an exact id finds that request only, as an identifier', async () => {
    const found = requests(await ok(alice, ids.follower!.toUpperCase()));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      id: ids.follower,
      match: 'exact',
      identifier: 'id',
      capabilityRequest: { field: 'id', excerpt: null, consolidatedIntoId: ids.primary },
    });
    // The member who requested it may read it too (catalog.read, the detail route's read).
    expect(idsOf(await ok(dave, ids.follower!))).toEqual([ids.follower]);
  });

  it('refuses a project filter with a kind that cannot carry it', async () => {
    const r = await search(alice, 'payout', { projectId: p.analyticsProject, kind: 'company' });
    expect(r.status).toBe(400);
  });
});
