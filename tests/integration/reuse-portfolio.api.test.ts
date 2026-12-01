import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AccessGrant,
  ApprovalRequest,
  CapabilityQueue,
  CapabilityRequest,
  ChangeProposal,
  InvitationCreated,
  MigrationPlan,
  ReuseCandidateList,
  ReuseProposal,
  ReuseProposalList,
  TaskDetail,
  VersionDeprecation,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { ordersV1, seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Capability portfolio (CAP-012..015, LIF-008; ADR-0039) against real PostgreSQL and Keycloak.
 * alice owner (provider decider), carol admin (billing requester, second approver), dave member
 * (analytics requester), bob another tenant.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let alice: ApiClient;
let carol: ApiClient;
let dave: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
const ids: Record<string, string> = {};

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const ok = async <T>(r: Promise<{ status: number; body: T }>, status: number) => {
  const res = await r;
  if (res.status !== status) throw new Error(`${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
};
const getCr = async (id: string) =>
  CapabilityRequest.parse(
    await compareApiRead(migrated.get(alice)!, alice, `/v1/capability-requests/${id}`, h),
  );
const taskState = async (id: string) =>
  (await db.su.query(`SELECT state FROM tasks WHERE id = $1`, [id])).rows[0].state as string;
const newTask = async (who: ApiClient, project: string, title: string) =>
  (await ok(who.post(`/v1/projects/${project}/tasks`, { title }, h), 201)).id as string;
const request = async (who: ApiClient, body: Record<string, unknown>) => {
  const path = `/v1/companies/${p.company}/capability-requests`;
  const headers = { ...h, 'Idempotency-Key': randomUUID() };
  const dto = CapabilityRequest.parse(await ok(migrated.get(who)!.post(path, body, headers), 201));
  expect(await ok(who.post(path, body, headers), 201)).toEqual(dto);
  return dto;
};
const act = async (id: string, action: string, who: ApiClient = alice, status = 200) => {
  const cur = await getCr(id);
  return migrated
    .get(who)!
    .post(
      `/v1/capability-requests/${id}/actions`,
      { action, reason: `${action} step` },
      ifm(cur.version),
    )
    .expect(status);
};
/** Arrange: drive a task to in_review the way a finished run would; a person then accepts it. */
const accept = async (id: string) => {
  for (const s of ['ready', 'running', 'in_review'])
    await db.su.query(`UPDATE tasks SET state = $2 WHERE id = $1 AND state <> $2`, [id, s]);
  const d = TaskDetail.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body);
  // Someone other than the task's creator reviews it (ADR-0061).
  const aliceId = (await alice.get('/v1/me').expect(200)).body.id as string;
  await (d.task.createdBy === aliceId ? dave : alice)
    .post(
      `/v1/tasks/${id}/transitions`,
      { to: 'accepted', reason: 'migration reviewed' },
      ifm(d.task.version),
    )
    .expect(200);
};
const approval = async (id: string) =>
  ApprovalRequest.parse((await alice.get(`/v1/approval-requests/${id}`, h).expect(200)).body);
const decide = async (id: string, who: ApiClient, status: number) => {
  const cur = await approval(id);
  return who
    .post(
      `/v1/approval-requests/${id}/decisions`,
      { decision: 'approve', reason: 'checked' },
      ifm(cur.version),
    )
    .expect(status);
};
const execute = async (id: string, who: ApiClient, status = 200) => {
  const cur = await approval(id);
  return who
    .at(native.publicUrl)
    .post(`/v1/approval-requests/${id}/execute`, {}, ifm(cur.version))
    .expect(status);
};
const deprecation = async (versionId: string) =>
  VersionDeprecation.parse(
    await compareApiRead(
      migrated.get(alice)!,
      alice,
      `/v1/interface-versions/${versionId}/migrations`,
      h,
    ),
  );
const sunset = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);

const refundBody = (overrides: Record<string, unknown> = {}) => ({
  requesterProjectId: p.analyticsProject,
  consumerApplicationId: p.analyticsApp,
  providerApplicationId: p.commerceApp,
  title: 'Refund totals per order',
  requestedOutcome: 'Orders expose refundedCents so insights can show net revenue.',
  acceptanceCriteria: ['GET /orders/{orderId} returns refundedCents'],
  inspectedVersionIds: [p.ordersV1],
  gapEvidence: 'Order schema in 1.0.0 has no refund information.',
  targetEnvironment: 'staging',
  dataClassification: 'internal',
  ...overrides,
});

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  const tenant = await createTenant(alice, 'portfolio-tenant');
  for (const [who, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  // A third team: billing, consumer of commerce and provider of invoices.
  ids.billingProject = (
    await ok(
      alice.post(`/v1/companies/${p.company}/projects`, { slug: 'billing', name: 'Billing' }, h),
      201,
    )
  ).id;
  const product = (
    await ok(
      alice.post(`/v1/companies/${p.company}/products`, { slug: 'finance', name: 'Finance' }, h),
      201,
    )
  ).id;
  ids.billingApp = (
    await ok(
      alice.post(
        `/v1/companies/${p.company}/applications`,
        {
          slug: 'billing',
          name: 'Billing Service',
          productId: product,
          owningProjectId: ids.billingProject,
        },
        h,
      ),
      201,
    )
  ).id;
  for (const app of [p.analyticsApp, ids.billingApp])
    await alice
      .post(
        `/v1/applications/${app}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(201);
  // Each consumer holds its own grant on the provider interface.
  for (const [app, who] of [
    [p.analyticsApp, dave],
    [ids.billingApp, carol],
  ] as const) {
    const g = AccessGrant.parse(
      await ok(
        migrated.get(who)!.post(
          '/v1/access-grants',
          {
            consumerApplicationId: app,
            interfaceId: p.ordersInterface,
            environment: 'staging',
            operations: ['GET /orders/{orderId}'],
            justification: 'Order lookups',
          },
          h,
        ),
        201,
      ),
    );
    await migrated
      .get(alice)!
      .post(
        `/v1/access-grants/${g.id}/decision`,
        { decision: 'approved', reason: 'Read-only', expiresInDays: 30 },
        ifm(g.version),
      )
      .expect(200);
    ids[`grant:${app}`] = g.id;
  }
});
afterAll(async () => {
  await stopNative(native?.child);
  await api.close();
  await db.drop();
});

describe('duplicate detection and consolidation (CAP-012)', () => {
  it('lists open, similar requests to the same provider on create and on read', async () => {
    ids.analyticsTask = await newTask(dave, p.analyticsProject, 'Show net revenue');
    const r1 = await request(dave, refundBody({ blockedTaskIds: [ids.analyticsTask] }));
    expect(r1.possibleDuplicates).toEqual([]);
    ids.r1 = r1.id;
    ids.billingTask = await newTask(carol, ids.billingProject, 'Net revenue on invoices');
    const r2 = await request(
      carol,
      refundBody({
        requesterProjectId: ids.billingProject,
        consumerApplicationId: ids.billingApp,
        title: 'Refund totals for each order',
        requestedOutcome: 'Orders expose refundedCents so billing can show net revenue.',
        blockedTaskIds: [ids.billingTask],
      }),
    );
    ids.r2 = r2.id;
    expect(r2.possibleDuplicates).toHaveLength(1);
    expect(r2.possibleDuplicates![0]).toMatchObject({
      id: r1.id,
      requesterProjectId: p.analyticsProject,
      consumerApplicationId: p.analyticsApp,
    });
    expect(r2.possibleDuplicates![0]!.similarity).toBeGreaterThanOrEqual(0.45);
    // Unrelated outcome: no duplicate. The original now sees the new one too.
    const r3 = await request(
      dave,
      refundBody({
        title: 'Bulk export of customer addresses',
        requestedOutcome: 'Provide a nightly CSV export of all customer shipping addresses.',
      }),
    );
    expect(r3.possibleDuplicates).toEqual([]);
    ids.r3 = r3.id;
    expect((await getCr(r1.id)).possibleDuplicates!.map((d) => d.id)).toEqual([r2.id]);
  });

  it('only a provider owner/admin who requested neither consolidates; scopes stay separate', async () => {
    await act(ids.r1!, 'triage');
    const r1 = CapabilityRequest.parse((await act(ids.r1!, 'accept')).body);
    const r2 = await getCr(ids.r2!);
    const consolidate = (who: ApiClient, version = r2.version, into = r1.id) =>
      migrated
        .get(who)!
        .post(
          `/v1/capability-requests/${r2.id}/consolidate`,
          { intoRequestId: into, reason: 'Same refund field for both consumers' },
          ifm(version),
        );
    await consolidate(dave).expect(403); // member
    await consolidate(carol).expect(403); // requester of r2
    await consolidate(alice, r2.version + 1).expect(412);
    await consolidate(bob).expect(404);
    await consolidate(alice, r2.version, r2.id).expect(409); // into itself
    const merged = CapabilityRequest.parse((await consolidate(alice).expect(200)).body);
    expect(merged).toMatchObject({
      consolidatedIntoId: r1.id,
      state: 'accepted',
      providerTaskId: r1.providerTaskId,
    });
    expect(merged.decisions.map((d) => d.kind)).toEqual([
      'submitted',
      'consolidated',
      'triage',
      'accepted',
    ]);
    expect(merged.decisions[1]!.relatedRequestId).toBe(r1.id);
    expect((await getCr(r1.id)).consolidatedRequestIds).toEqual([r2.id]);
    // The billing team's own task now waits on the one provider task.
    const dep = await db.su.query(
      `SELECT 1 FROM task_dependencies WHERE task_id = $1 AND depends_on_task_id = $2`,
      [ids.billingTask, r1.providerTaskId],
    );
    expect(dep.rowCount).toBe(1);
    // The provider acts on the primary only.
    await act(r2.id, 'start', alice, 409);
    await consolidate(alice, merged.version).expect(409);
  });

  it('one provider task and one delivery serve both; verification and grants stay per consumer', async () => {
    await act(ids.r1!, 'start');
    await act(ids.r1!, 'submit_review');
    expect((await getCr(ids.r2!)).state).toBe('provider_review');
    const ev = (
      await db.su.query(`SELECT id FROM evidence_records WHERE subject_id = $1`, [p.ordersV1])
    ).rows[0].id as string;
    const r1 = await getCr(ids.r1!);
    await migrated
      .get(alice)!
      .post(
        `/v1/capability-requests/${ids.r2}/delivery`,
        { interfaceVersionId: p.ordersV1, providerEvidenceIds: [ev], reason: 'x' },
        ifm((await getCr(ids.r2!)).version),
      )
      .expect(409);
    await migrated
      .get(alice)!
      .post(
        `/v1/capability-requests/${r1.id}/delivery`,
        { interfaceVersionId: p.ordersV1, providerEvidenceIds: [ev], reason: 'Published' },
        ifm(r1.version),
      )
      .expect(200);
    const r2 = await getCr(ids.r2!);
    expect(r2).toMatchObject({ state: 'published', deliveredVersionId: p.ordersV1 });
    expect(await taskState(ids.analyticsTask!)).toBe('ready');
    expect(await taskState(ids.billingTask!)).toBe('ready');
    const providerTasks = await db.su.query(
      `SELECT id FROM tasks WHERE source = 'capability_request' AND source_ref IN ($1, $2)`,
      [ids.r1, ids.r2],
    );
    expect(providerTasks.rowCount).toBe(1);
    // Each consumer verifies its own request.
    const verify = (who: ApiClient, id: string, version: number) =>
      migrated.get(who)!.post(
        `/v1/capability-requests/${id}/verification`,
        {
          result: 'passed',
          reason: 'consumer tests',
          evidence: { origin: 'ci:contract-tests', summary: { tests: 3 } },
        },
        ifm(version),
      );
    await verify(dave, ids.r1!, (await getCr(ids.r1!)).version).expect(200);
    expect((await getCr(ids.r1!)).state).toBe('verified_closed');
    expect((await getCr(ids.r2!)).state).toBe('published');
    await verify(carol, ids.r2!, r2.version).expect(200);
    expect((await getCr(ids.r2!)).state).toBe('verified_closed');
    // Authorization scopes were never merged: one grant per consumer, untouched.
    const grants = await db.su.query(
      `SELECT id, consumer_application_id, status FROM access_grants ORDER BY created_at`,
    );
    expect(grants.rows).toEqual([
      {
        id: ids[`grant:${p.analyticsApp}`],
        consumer_application_id: p.analyticsApp,
        status: 'approved',
      },
      {
        id: ids[`grant:${ids.billingApp}`],
        consumer_application_id: ids.billingApp,
        status: 'approved',
      },
    ]);
    const billing = (
      await migrated
        .get(carol)!
        .get(`/v1/applications/${ids.billingApp}/access-grants`, h)
        .expect(200)
    ).body as { items: { consumerApplicationId: string }[] };
    expect(billing.items.map((g) => g.consumerApplicationId)).toEqual([ids.billingApp]);
  });
});

describe('provider scheduling and queue (CAP-013)', () => {
  it('records scheduled decisions and orders the provider queue by priority, date, then age', async () => {
    const mk = async (title: string, outcome: string, who = dave) =>
      (await request(who, refundBody({ title, requestedOutcome: outcome }))).id;
    ids.r4 = await mk('Shipment webhooks', 'Send a webhook whenever an order ships.');
    ids.r5 = await mk('Order search by email', 'Allow looking up orders by customer email.');
    ids.r6 = await mk(
      'Gift card balance',
      'Expose remaining gift card balance on the account.',
      carol,
    );
    const schedule = async (
      id: string,
      who: ApiClient,
      body: Record<string, unknown>,
      status = 200,
    ) =>
      migrated
        .get(who)!
        .post(
          `/v1/capability-requests/${id}/schedule`,
          { reason: 'capacity planning', ...body },
          ifm((await getCr(id)).version),
        )
        .expect(status);
    await schedule(ids.r5!, dave, { providerPriority: 1 }, 403); // member
    await schedule(ids.r6!, carol, { providerPriority: 1 }, 403); // its requester
    await schedule(ids.r5!, alice, { providerPriority: 9 }, 400);
    await alice
      .post(
        `/v1/capability-requests/${ids.r5}/schedule`,
        { providerPriority: 1, reason: 'x' },
        ifm((await getCr(ids.r5!)).version + 1),
      )
      .expect(412);
    const r5 = CapabilityRequest.parse(
      (
        await schedule(ids.r5!, alice, {
          providerPriority: 1,
          scheduledFor: '2027-01-15',
          capacityNote: 'Two engineers in January',
        })
      ).body,
    );
    expect(r5).toMatchObject({
      providerPriority: 1,
      scheduledFor: '2027-01-15',
      capacityNote: 'Two engineers in January',
    });
    expect(r5.decisions.at(-1)).toMatchObject({
      kind: 'scheduled',
      providerPriority: 1,
      scheduledFor: '2027-01-15',
      capacityNote: 'Two engineers in January',
      fromState: 'submitted',
      toState: 'submitted',
    });
    await schedule(ids.r4!, alice, { providerPriority: 2, scheduledFor: '2027-02-01' });
    // A re-schedule appends another decision; history keeps both.
    await schedule(ids.r4!, alice, { providerPriority: 2, scheduledFor: '2026-12-20' });
    await compareApiRead(
      migrated.get(alice)!,
      alice,
      `/v1/companies/${p.company}/capability-requests`,
      h,
    );
    const r4 = await getCr(ids.r4!);
    expect(r4.decisions.filter((d) => d.kind === 'scheduled').map((d) => d.scheduledFor)).toEqual([
      '2027-02-01',
      '2026-12-20',
    ]);
    await schedule(ids.r1!, alice, { providerPriority: 1 }, 409); // closed
    await schedule(ids.r2!, alice, { providerPriority: 1 }, 409); // consolidated

    const q = CapabilityQueue.parse(
      await compareApiRead(
        migrated.get(dave)!,
        dave,
        `/v1/projects/${p.commerceProject}/capability-queue`,
        h,
      ),
    );
    expect(q.items.map((i) => i.requestId)).toEqual([ids.r5, ids.r4, ids.r3, ids.r6]);
    expect(q.items[0]).toMatchObject({ consumingApplications: 1, providerPriority: 1 });
    await migrated
      .get(bob)!
      .get(`/v1/projects/${p.commerceProject}/capability-queue`, h)
      .expect(404);
  });

  it('counts every consuming application waiting on consolidated work', async () => {
    const extra = await request(
      carol,
      refundBody({
        requesterProjectId: ids.billingProject,
        consumerApplicationId: ids.billingApp,
        title: 'Webhooks when orders ship',
        requestedOutcome: 'Send a webhook whenever an order ships to billing.',
      }),
    );
    expect(extra.possibleDuplicates!.map((d) => d.id)).toContain(ids.r4);
    await migrated
      .get(alice)!
      .post(
        `/v1/capability-requests/${extra.id}/consolidate`,
        { intoRequestId: ids.r4, reason: 'same webhook' },
        ifm(extra.version),
      )
      .expect(200);
    const q = CapabilityQueue.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/projects/${p.commerceProject}/capability-queue`,
        h,
      ),
    );
    const r4 = q.items.find((i) => i.requestId === ids.r4)!;
    expect(r4).toMatchObject({ consumingApplications: 2, consolidatedRequestIds: [extra.id] });
    expect(q.items.some((i) => i.requestId === extra.id)).toBe(false);
  });
});

describe('consolidation edge cases (review fix round 1)', () => {
  const ev = async () =>
    (await db.su.query(`SELECT id FROM evidence_records WHERE subject_id = $1`, [p.ordersV1]))
      .rows[0].id as string;
  const consolidate = async (id: string, into: string, who: ApiClient = alice) =>
    migrated
      .get(who)!
      .post(
        `/v1/capability-requests/${id}/consolidate`,
        { intoRequestId: into, reason: 'one piece of work' },
        ifm((await getCr(id)).version),
      );
  const deliver = async (id: string) =>
    migrated
      .get(alice)!
      .post(
        `/v1/capability-requests/${id}/delivery`,
        { interfaceVersionId: p.ordersV1, providerEvidenceIds: [await ev()], reason: 'Published' },
        ifm((await getCr(id)).version),
      )
      .expect(200);

  it('refuses to consolidate requests for different environments; a mismatched follower stays unpublished', async () => {
    const primary = await request(
      dave,
      refundBody({ title: 'Loyalty points', requestedOutcome: 'Show loyalty points per order.' }),
    );
    const prod = await request(
      dave,
      refundBody({
        title: 'Loyalty points in production',
        requestedOutcome: 'Show loyalty points per order in production.',
        targetEnvironment: 'production',
      }),
    );
    const r = await consolidate(prod.id, primary.id);
    expect(r.status).toBe(409);
    expect(r.body.detail).toMatch(/one delivery cannot serve both/);
    // Defense in depth: a follower whose environment no longer matches is never published.
    const follower = await request(
      dave,
      refundBody({ title: 'Loyalty totals', requestedOutcome: 'Total loyalty points per order.' }),
    );
    expect((await consolidate(follower.id, primary.id)).status).toBe(200);
    await db.su.query(
      `UPDATE capability_requests SET target_environment = 'production' WHERE id = $1`,
      [follower.id],
    );
    for (const step of ['triage', 'accept', 'start', 'submit_review']) await act(primary.id, step);
    await deliver(primary.id);
    expect((await getCr(primary.id)).state).toBe('published');
    const f = await getCr(follower.id);
    expect(f.state).toBe('provider_review');
    expect(f.deliveredVersionId).toBeNull();
    expect(f.decisions.at(-1)).toMatchObject({
      kind: 'delivery_not_applicable',
      relatedRequestId: primary.id,
    });
  });

  it('a cancelled primary releases its followers; consolidators and schedulers cannot verify', async () => {
    const primary = await request(
      dave,
      refundBody({ title: 'Tax breakdown', requestedOutcome: 'Return tax lines on each order.' }),
    );
    const follower = await request(
      dave,
      refundBody({ title: 'Tax lines', requestedOutcome: 'Order tax lines for invoicing.' }),
    );
    // carol (admin) requested neither: she consolidates.
    expect((await consolidate(follower.id, primary.id, carol)).status).toBe(200);
    const sched = (who: ApiClient, id: string, version: number) =>
      who.post(
        `/v1/capability-requests/${id}/schedule`,
        { providerPriority: 2, reason: 'plan' },
        ifm(version),
      );
    await sched(alice, follower.id, (await getCr(follower.id)).version).expect(409);
    await act(primary.id, 'cancel', dave);
    const released = await getCr(follower.id);
    expect(released.state).toBe('submitted');
    expect(released.decisions.at(-1)).toMatchObject({
      kind: 'consolidation_released',
      relatedRequestId: primary.id,
    });
    const q = CapabilityQueue.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/projects/${p.commerceProject}/capability-queue`,
        h,
      ),
    );
    expect(q.items.map((i) => i.requestId)).toContain(follower.id);
    expect(q.items.map((i) => i.requestId)).not.toContain(primary.id);
    await sched(alice, follower.id, released.version).expect(200);
    // The provider now acts on it directly, through delivery.
    for (const step of ['triage', 'accept', 'start', 'submit_review']) await act(follower.id, step);
    await deliver(follower.id);
    const verify = async (who: ApiClient) =>
      migrated.get(who)!.post(
        `/v1/capability-requests/${follower.id}/verification`,
        {
          result: 'passed',
          reason: 'consumer tests',
          evidence: { origin: 'ci:contract-tests', summary: {} },
        },
        ifm((await getCr(follower.id)).version),
      );
    expect((await verify(carol)).status).toBe(403); // consolidated it
    expect((await verify(dave)).status).toBe(200);
  });

  it('a stale version predicate answers 412, never 500', async () => {
    const r = await request(
      dave,
      refundBody({ title: 'Currency rates', requestedOutcome: 'Expose the FX rate used.' }),
    );
    await alice
      .post(
        `/v1/capability-requests/${r.id}/schedule`,
        { providerPriority: 3, reason: 'x' },
        ifm(r.version + 5),
      )
      .expect(412);
  });
});

describe('reuse candidates and proposals (CAP-014)', () => {
  it('groups three or more similar requests that reach two or more providers', async () => {
    const r7 = await request(
      dave,
      refundBody({
        providerApplicationId: ids.billingApp,
        title: 'Refunded amount per invoice',
        requestedOutcome: 'Invoices expose refundedCents so insights can show net revenue.',
        inspectedVersionIds: [],
      }),
    );
    ids.r7 = r7.id;
    const c = ReuseCandidateList.parse(
      await compareApiRead(
        migrated.get(dave)!,
        dave,
        `/v1/companies/${p.company}/reuse-candidates`,
        h,
      ),
    );
    expect(c.threshold).toBe(0.45);
    expect(c.groups).toHaveLength(1);
    const g = c.groups[0]!;
    expect(g.requests.map((r) => r.id).sort()).toEqual([ids.r1, ids.r2, ids.r7].sort());
    expect(g.providerApplicationIds).toEqual([p.commerceApp, ids.billingApp].sort());
    expect(g.minSimilarity).toBeGreaterThanOrEqual(0.45);
    await migrated.get(bob)!.get(`/v1/companies/${p.company}/reuse-candidates`, h).expect(404);
  });

  it('records a proposal that only someone other than the proposer can approve', async () => {
    const body = {
      requestIds: [ids.r1, ids.r2, ids.r7],
      rationale: 'Refund data is requested from two providers; commerce should own it once.',
      proposedOwnerProjectId: p.commerceProject,
    };
    await migrated
      .get(dave)!
      .post(`/v1/companies/${p.company}/reuse-proposals`, { ...body, requestIds: [ids.r1] }, h)
      .expect(400);
    await migrated
      .get(dave)!
      .post(
        `/v1/companies/${p.company}/reuse-proposals`,
        { ...body, requestIds: [ids.r1, randomUUID()] },
        h,
      )
      .expect(404);
    await migrated
      .get(bob)!
      .post(`/v1/companies/${p.company}/reuse-proposals`, body, h)
      .expect(404);
    const key = { ...h, 'Idempotency-Key': randomUUID() };
    const prop = ReuseProposal.parse(
      await ok(
        migrated.get(dave)!.post(`/v1/companies/${p.company}/reuse-proposals`, body, key),
        201,
      ),
    );
    const replay = ReuseProposal.parse(
      await ok(dave.post(`/v1/companies/${p.company}/reuse-proposals`, body, key), 201),
    );
    expect(replay).toEqual(prop);
    expect(prop).toMatchObject({ status: 'proposed', approvalStatus: 'pending' });
    expect(prop.approvalRequestId).toBeTruthy();
    const a = await approval(prop.approvalRequestId!);
    expect(a).toMatchObject({ action: 'architecture.reuse' });
    expect(a.target).toMatchObject({
      reuseProposalId: prop.id,
      requestIds: [ids.r1, ids.r2, ids.r7].sort(),
    });
    // Nobody else can raise the approval for it; the proposer cannot approve it.
    await alice
      .at(native.publicUrl)
      .post(
        `/v1/companies/${p.company}/approval-requests`,
        { action: 'architecture.reuse', target: { reuseProposalId: prop.id }, reason: 'mine' },
        h,
      )
      .expect(403);
    await decide(a.id, dave, 403);
    await decide(a.id, carol, 200);
    await execute(a.id, dave);
    const list = ReuseProposalList.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/companies/${p.company}/reuse-proposals`,
        h,
      ),
    );
    expect(list.items[0]).toMatchObject({
      id: prop.id,
      status: 'accepted',
      approvalStatus: 'executed',
    });
    await migrated.get(bob)!.get(`/v1/companies/${p.company}/reuse-proposals`, h).expect(404);
  });
});

describe('migration plans (LIF-008)', () => {
  it('lists every consumer with project, repositories, task, contract tests and status', async () => {
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme-demo/analytics.git' },
        h,
      )
      .expect(201);
    const breaking = ordersV1() as {
      components: {
        schemas: { Order: { required: string[]; properties: Record<string, unknown> } };
      };
    };
    breaking.components.schemas.Order.required = breaking.components.schemas.Order.required.filter(
      (r) => r !== 'currency',
    );
    delete breaking.components.schemas.Order.properties.currency;
    const prop = ChangeProposal.parse(
      await ok(
        dave.post(
          `/v1/interfaces/${p.ordersInterface}/change-proposals`,
          { semanticVersion: '2.0.0', contract: breaking },
          h,
        ),
        201,
      ),
    );
    ids.proposal = prop.id;
    const billingMigration = prop.knownConsumers.find(
      (c) => c.consumerApplicationId === ids.billingApp,
    )!.migrationTaskId!;
    // The billing migration waits on other unaccepted work.
    const prereq = await newTask(carol, ids.billingProject, 'Upgrade the HTTP client first');
    await carol
      .post(
        `/v1/tasks/${billingMigration}/dependencies`,
        { dependsOnTaskId: prereq, reason: 'client upgrade' },
        h,
      )
      .expect(201);
    const plan = MigrationPlan.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/change-proposals/${prop.id}/migration-plan`,
        h,
      ),
    );
    expect(plan.approvedBy).toBeNull();
    expect(plan.items).toHaveLength(2);
    const analytics = plan.items.find((i) => i.consumerApplicationId === p.analyticsApp)!;
    expect(analytics).toMatchObject({
      owningProjectId: p.analyticsProject,
      owningProjectName: 'Analytics',
      status: 'pending',
      waitingOn: [],
    });
    expect(analytics.repositories.map((r) => r.sourceUri)).toEqual([
      'https://github.com/acme-demo/analytics',
    ]);
    expect(analytics.requiredContractTests[0]).toMatch(
      /consumer contract tests pass against 2\.0\.0/,
    );
    const billing = plan.items.find((i) => i.consumerApplicationId === ids.billingApp)!;
    expect(billing.waitingOn.map((w) => w.id)).toEqual([prereq]);
    await bob.get(`/v1/change-proposals/${prop.id}/migration-plan`, h).expect(404);
  });

  it('approval by someone other than the proposer readies only tasks with nothing else open', async () => {
    const plan = MigrationPlan.parse(
      await compareApiRead(
        migrated.get(alice)!,
        alice,
        `/v1/change-proposals/${ids.proposal}/migration-plan`,
        h,
      ),
    );
    const approve = (who: ApiClient, version = plan.version) =>
      migrated
        .get(who)!
        .post(
          `/v1/change-proposals/${ids.proposal}/approve-plan`,
          { reason: 'Analytics first, billing after the client upgrade' },
          ifm(version),
        );
    await approve(dave).expect(403); // proposer (and member)
    await approve(alice, plan.version + 1).expect(412);
    await approve(bob).expect(404);
    const done = MigrationPlan.parse((await approve(carol).expect(200)).body);
    expect(done.approvedBy).toBeTruthy();
    const analytics = done.items.find((i) => i.consumerApplicationId === p.analyticsApp)!;
    const billing = done.items.find((i) => i.consumerApplicationId === ids.billingApp)!;
    expect(analytics.migrationTask!.state).toBe('ready');
    expect(billing.migrationTask!.state).toBe('proposed');
    expect(billing.waitingOn).toHaveLength(1);
    await approve(alice, done.version).expect(409);
  });
});

describe('multi-stage deprecation (CAP-015)', () => {
  it('deprecation needs an owner/admin, a future sunset and an active sibling replacement', async () => {
    const add = ordersV1() as { paths: Record<string, unknown> };
    add.paths['/health'] = { get: { responses: { '200': { description: 'ok' } } } };
    ids.ordersV11 = (
      await ok(
        alice.post(
          `/v1/interfaces/${p.ordersInterface}/versions`,
          {
            semanticVersion: '1.1.0',
            environments: ['staging'],
            requiredScopes: [],
            contract: add,
          },
          h,
        ),
        201,
      )
    ).id;
    const v = await deprecation(p.ordersV1);
    expect(v).toMatchObject({ lifecycle: 'active', migrations: [] });
    const dep = (who: ApiClient, body: Record<string, unknown>, version = v.lifecycleVersion) =>
      migrated.get(who)!.post(
        `/v1/interface-versions/${p.ordersV1}/deprecate`,
        {
          sunsetDate: sunset,
          replacementVersionId: ids.ordersV11,
          reason: '1.1 supersedes',
          ...body,
        },
        ifm(version),
      );
    await dep(dave, {}).expect(403);
    await dep(alice, {}, v.lifecycleVersion + 1).expect(412);
    await dep(alice, { sunsetDate: '2020-01-01' }).expect(400);
    await dep(alice, { replacementVersionId: p.ordersV1 }).expect(400);
    await dep(bob, {}).expect(404);
    const d = VersionDeprecation.parse((await dep(alice, {}).expect(200)).body);
    expect(d).toMatchObject({
      lifecycle: 'deprecated',
      sunsetDate: sunset,
      replacementVersionId: ids.ordersV11,
    });
    expect(d.migrations.map((m) => m.consumerApplicationId).sort()).toEqual(
      [p.analyticsApp, ids.billingApp].sort(),
    );
    expect(d.migrations.every((m) => m.status === 'pending')).toBe(true);
    expect(d.unmigratedConsumerApplicationIds).toEqual([p.analyticsApp, ids.billingApp].sort());
    const tasks = await db.su.query(
      `SELECT project_id, source, source_ref, state FROM tasks WHERE id = ANY($1) ORDER BY project_id`,
      [d.migrations.map((m) => m.migrationTaskId)],
    );
    expect(tasks.rows.map((t) => t.project_id).sort()).toEqual(
      [p.analyticsProject, ids.billingProject].sort(),
    );
    expect(
      tasks.rows.every(
        (t) => t.source === 'change_proposal' && t.source_ref === `interface_version:${p.ordersV1}`,
      ),
    ).toBe(true);
    await dep(alice, {}, d.lifecycleVersion).expect(409);
  });

  it('retirement is refused until every consumer migrated, and migration needs accepted work', async () => {
    const d = await deprecation(p.ordersV1);
    const retire = (who: ApiClient, version: number) =>
      migrated
        .get(who)!
        .post(
          `/v1/interface-versions/${p.ordersV1}/retire`,
          { reason: 'sunset reached' },
          ifm(version),
        );
    expect((await retire(alice, d.lifecycleVersion).expect(409)).body.detail).toMatch(
      /2 consumer\(s\) have not migrated/,
    );
    const m = d.migrations.find((x) => x.consumerApplicationId === p.analyticsApp)!;
    const status = (status: string, version: number, code: number, who: ApiClient = dave) =>
      migrated
        .get(who)!
        .post(
          `/v1/consumer-migrations/${m.id}/status`,
          { status, reason: `analytics ${status}` },
          ifm(version),
        )
        .expect(code);
    await status('in_progress', m.version + 1, 412);
    await status('in_progress', m.version, 404, bob);
    await status('in_progress', m.version, 200);
    const cur = (await deprecation(p.ordersV1)).migrations.find((x) => x.id === m.id)!;
    // Progress only: closing needs the completion form (ADR-0077).
    await status('migrated', cur.version, 400);
    const complete = (code: number) =>
      dave
        .post(
          `/v1/consumer-migrations/${m.id}/complete`,
          {
            outcome: 'migrated',
            consumerApplicationId: p.analyticsApp,
            environment: 'staging',
            replacementVersionId: ids.ordersV11,
            reason: 'analytics on 1.1.0',
            evidence: {
              environment: 'staging',
              result: 'passed',
              origin: 'ci',
              artifactUri: 'https://ci.example/analytics/1',
            },
          },
          ifm(cur.version),
        )
        .expect(code);
    expect((await complete(409)).body.detail).toMatch(/must be accepted/);
    await accept(m.migrationTaskId);
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: ids.ordersV11, environment: 'staging' },
        h,
      )
      .expect(201);
    const after = VersionDeprecation.parse((await complete(200)).body);
    expect(after.migrations.find((x) => x.id === m.id)).toMatchObject({ status: 'migrated' });
    expect(after.unmigratedConsumerApplicationIds).toEqual([ids.billingApp]);
    const edge = await db.su.query(`SELECT retired_at FROM dependency_edges WHERE id = $1`, [
      m.edgeId,
    ]);
    expect(edge.rows[0].retired_at).not.toBeNull();
    expect((await retire(alice, after.lifecycleVersion).expect(409)).body.detail).toMatch(
      /1 consumer\(s\)/,
    );
  });

  it('an exception approved and executed by others names exactly the consumers left behind', async () => {
    const ask = (who: ApiClient, versionId = p.ordersV1) =>
      who.at(native.publicUrl).post(
        `/v1/companies/${p.company}/approval-requests`,
        {
          action: 'contract.retire_exception',
          target: { interfaceVersionId: versionId },
          reason: 'Billing migrates next quarter; it has a frozen client',
        },
        h,
      );
    await ask(bob).expect(404);
    await ask(dave, ids.ordersV11!).expect(409); // active, not deprecated
    const ex = ApprovalRequest.parse((await ask(dave).expect(201)).body);
    expect(ex.target).toEqual({
      interfaceVersionId: p.ordersV1,
      unmigratedConsumerApplicationIds: [ids.billingApp],
    });
    await decide(ex.id, dave, 403); // no self-approval
    const d = await deprecation(p.ordersV1);
    // Approved but not executed does not count.
    await decide(ex.id, carol, 200);
    await migrated
      .get(alice)!
      .post(
        `/v1/interface-versions/${p.ordersV1}/retire`,
        { reason: 'sunset' },
        ifm(d.lifecycleVersion),
      )
      .expect(409);
    await execute(ex.id, dave);
    const marked = await deprecation(p.ordersV1);
    expect(marked.migrations.find((x) => x.consumerApplicationId === ids.billingApp)).toMatchObject(
      { status: 'exception', exceptionApprovalId: ex.id },
    );
    await migrated
      .get(dave)!
      .post(
        `/v1/interface-versions/${p.ordersV1}/retire`,
        { reason: 'sunset' },
        ifm(marked.lifecycleVersion),
      )
      .expect(403);
    const retired = VersionDeprecation.parse(
      (
        await migrated
          .get(alice)!
          .post(
            `/v1/interface-versions/${p.ordersV1}/retire`,
            { reason: 'sunset reached with an approved exception' },
            ifm(marked.lifecycleVersion),
          )
          .expect(200)
      ).body,
    );
    expect(retired.lifecycle).toBe('retired');
    expect(retired.retiredAt).toBeTruthy();
    const audit = await db.su.query(
      `SELECT event_metadata->>'exceptionApprovalId' AS ex FROM audit_events WHERE action = 'interface_version.retired' AND resource_id = $1`,
      [p.ordersV1],
    );
    expect(audit.rows).toEqual([{ ex: ex.id }]);
  });

  it('a retired version takes no new dependencies; an all-retired interface takes no new grants', async () => {
    const consumer = (
      await ok(
        alice.post(
          `/v1/companies/${p.company}/applications`,
          {
            slug: 'reports',
            name: 'Reports',
            productId: (
              await db.su.query(`SELECT product_id FROM applications WHERE id = $1`, [
                p.analyticsApp,
              ])
            ).rows[0].product_id,
            owningProjectId: p.analyticsProject,
          },
          h,
        ),
        201,
      )
    ).id as string;
    const r = await alice
      .post(
        `/v1/applications/${consumer}/dependencies`,
        { interfaceVersionId: p.ordersV1, environment: 'staging' },
        h,
      )
      .expect(409);
    expect(r.body.detail).toMatch(/retired/);
    // The database refuses it too (defense in depth).
    await expect(
      db.su.query(
        `INSERT INTO dependency_edges (tenant_id, company_id, consumer_application_id, provider_application_id,
           interface_version_id, environment, provenance, created_by)
         SELECT tenant_id, company_id, $1, application_id, id, 'staging', 'inferred_candidate', published_by
           FROM interface_versions WHERE id = $2`,
        [consumer, p.ordersV1],
      ),
    ).rejects.toThrow(/retired/);
    // A small interface whose only version is retired (no consumers: no exception needed).
    const iface = (
      await ok(
        alice.post(
          `/v1/applications/${p.commerceApp}/interfaces`,
          { slug: 'refunds', name: 'Refunds' },
          h,
        ),
        201,
      )
    ).id as string;
    const v = (
      await ok(
        alice.post(
          `/v1/interfaces/${iface}/versions`,
          {
            semanticVersion: '1.0.0',
            environments: ['staging'],
            requiredScopes: [],
            contract: ordersV1(),
          },
          h,
        ),
        201,
      )
    ).id as string;
    let d = await deprecation(v);
    d = VersionDeprecation.parse(
      (
        await migrated
          .get(alice)!
          .post(
            `/v1/interface-versions/${v}/deprecate`,
            { sunsetDate: sunset, reason: 'folded into orders' },
            ifm(d.lifecycleVersion),
          )
          .expect(200)
      ).body,
    );
    expect(d.migrations).toEqual([]);
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/companies/${p.company}/approval-requests`,
        { action: 'contract.retire_exception', target: { interfaceVersionId: v }, reason: 'none' },
        h,
      )
      .expect(409);
    await migrated
      .get(alice)!
      .post(`/v1/interface-versions/${v}/retire`, { reason: 'unused' }, ifm(d.lifecycleVersion))
      .expect(200);
    const g = await migrated
      .get(dave)!
      .post(
        '/v1/access-grants',
        {
          consumerApplicationId: p.analyticsApp,
          interfaceId: iface,
          environment: 'staging',
          operations: ['GET /orders/{orderId}'],
          justification: 'refund lookups',
        },
        h,
      )
      .expect(409);
    expect(g.body.detail).toMatch(/retired|unretired/);
    await expect(
      db.su.query(
        `INSERT INTO access_grants (tenant_id, company_id, consumer_application_id, provider_application_id,
           interface_id, environment, operations, justification, requested_by)
         SELECT tenant_id, company_id, $1, application_id, id, 'staging', ARRAY['GET /orders/{orderId}'], 'x', $1
           FROM interfaces WHERE id = $2`,
        [p.analyticsApp, iface],
      ),
    ).rejects.toThrow(/no unretired version/);
  });
});

describe('deprecated versions keep their migration list complete', () => {
  it('a consumer declared after deprecation gets its migration and task', async () => {
    const iface = (
      await ok(
        alice.post(
          `/v1/applications/${p.commerceApp}/interfaces`,
          { slug: 'payouts', name: 'Payouts' },
          h,
        ),
        201,
      )
    ).id as string;
    const v = (
      await ok(
        alice.post(
          `/v1/interfaces/${iface}/versions`,
          {
            semanticVersion: '1.0.0',
            environments: ['staging'],
            requiredScopes: [],
            contract: ordersV1(),
          },
          h,
        ),
        201,
      )
    ).id as string;
    const d = await deprecation(v);
    const dep = await migrated
      .get(alice)!
      .post(
        `/v1/interface-versions/${v}/deprecate`,
        { sunsetDate: sunset, reason: 'moving to orders' },
        ifm(d.lifecycleVersion),
      )
      .expect(200);
    expect(dep.headers.etag).toBe(`"${d.lifecycleVersion + 1}"`);
    // Deprecating twice: 409 with the current version, 412 with the old one.
    await migrated
      .get(alice)!
      .post(
        `/v1/interface-versions/${v}/deprecate`,
        { sunsetDate: sunset, reason: 'again' },
        ifm(d.lifecycleVersion + 1),
      )
      .expect(409);
    await migrated
      .get(alice)!
      .post(
        `/v1/interface-versions/${v}/deprecate`,
        { sunsetDate: sunset, reason: 'again' },
        ifm(d.lifecycleVersion),
      )
      .expect(412);
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/dependencies`,
        { interfaceVersionId: v, environment: 'staging' },
        h,
      )
      .expect(201);
    const after = await deprecation(v);
    expect(after.migrations).toHaveLength(1);
    expect(after.migrations[0]).toMatchObject({
      consumerApplicationId: p.analyticsApp,
      owningProjectId: p.analyticsProject,
      status: 'pending',
    });
    expect(await taskState(after.migrations[0]!.migrationTaskId)).toBe('proposed');
    const m = after.migrations[0]!;
    const st = await migrated
      .get(dave)!
      .post(
        `/v1/consumer-migrations/${m.id}/status`,
        { status: 'in_progress', reason: 'started' },
        ifm(m.version),
      )
      .expect(200);
    expect(st.headers.etag).toBe(`"${m.version + 1}"`);
  });
});

describe('cross-tenant isolation (portfolio routes)', () => {
  it('every new id-bearing route answers 404 to another tenant', async () => {
    const d = await deprecation(ids.ordersV11!);
    const migration = (await deprecation(p.ordersV1)).migrations[0]!;
    const cases: [string, string, unknown?][] = [
      ['get', `/v1/projects/${p.commerceProject}/capability-queue`],
      ['get', `/v1/companies/${p.company}/reuse-candidates`],
      ['get', `/v1/companies/${p.company}/reuse-proposals`],
      ['get', `/v1/interface-versions/${p.ordersV1}/migrations`],
      ['get', `/v1/change-proposals/${ids.proposal}/migration-plan`],
      ['post', `/v1/capability-requests/${ids.r3}/schedule`, { providerPriority: 1, reason: 'x' }],
      [
        'post',
        `/v1/capability-requests/${ids.r3}/consolidate`,
        { intoRequestId: ids.r4, reason: 'x' },
      ],
      [
        'post',
        `/v1/interface-versions/${ids.ordersV11}/deprecate`,
        { sunsetDate: sunset, reason: 'x' },
      ],
      ['post', `/v1/interface-versions/${ids.ordersV11}/retire`, { reason: 'x' }],
      [
        'post',
        `/v1/consumer-migrations/${migration.id}/status`,
        { status: 'in_progress', reason: 'x' },
      ],
      [
        'post',
        `/v1/consumer-migrations/${migration.id}/complete`,
        {
          outcome: 'removed',
          consumerApplicationId: migration.consumerApplicationId,
          environment: 'staging',
          reason: 'x',
          evidence: { environment: 'staging', origin: 'x', artifactUri: 'https://x.example/1' },
        },
      ],
      ['post', `/v1/change-proposals/${ids.proposal}/approve-plan`, { reason: 'x' }],
    ];
    for (const [method, path, body] of cases) {
      const r =
        method === 'get'
          ? await bob.get(path, ifm(d.lifecycleVersion))
          : await bob.post(path, body, ifm(1));
      expect(r.status, `${method} ${path}`).toBe(404);
    }
  });
});
