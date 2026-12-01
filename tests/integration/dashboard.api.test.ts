import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  CapabilityRequest,
  InvitationCreated,
  ProjectDashboard,
  Requirement,
  RequirementLink,
  RequirementList,
  RequirementTrace,
  Task,
  TaskTransitionResult,
  TimelinePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Project dashboard, timeline and requirements traceability (PRD WORK-001, WORK-004). Every
 * number is produced by real flows through the public API and a real Temporal worker; the model
 * is the TEST-ONLY scripted adapter so usage is exact.
 */
let db: TestDatabase;
let api: RustTestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `dash-${randomUUID()}`;
let model = new ScriptedModel(() => ({ content: 'done', promptTokens: 300, completionTokens: 45 }));
const ifm = (v: number, base = h) => ({ ...base, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;

const task = async (title: string, extra: object = {}, project = p.commerceProject) =>
  Task.parse(
    (await dave.post(`/v1/projects/${project}/tasks`, { title, ...extra }, h).expect(201)).body,
  );
const move = async (t: { id: string; version: number }, to: string, reason = 'go') =>
  TaskTransitionResult.parse(
    (await alice.post(`/v1/tasks/${t.id}/transitions`, { to, reason }, ifm(t.version)).expect(200))
      .body,
  );
const runTo = async (taskId: string, done: string) => {
  const run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: ids.agent }, h).expect(202)).body,
  );
  return AgentRun.parse(await waitForRun(alice, tenant, run.id, (r) => r.state === done));
};
const dashboard = async (project = p.commerceProject, who = alice) => {
  const path = `/v1/projects/${project}/dashboard`;
  const reader = client(native.publicUrl, who === carol ? 'carol@alpha.test' : 'alice@alpha.test');
  const [migrated, original] = await Promise.all(
    [reader, who].map((c) => c.get(path, h).expect(200)),
  );
  expect(migrated.body).toEqual(original.body);
  return ProjectDashboard.parse(migrated.body);
};

// Arranged once by real flows; asserted by the tests below.
const t = {} as Record<
  'schema' | 'api' | 'flaky' | 'parked' | 'withdrawn' | 'docs' | 'integrate',
  ReturnType<typeof Task.parse>
>;
const runs = {} as Record<'schema' | 'flaky', ReturnType<typeof AgentRun.parse>>;
let cr: ReturnType<typeof CapabilityRequest.parse>;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  native = await startNative(db.runtimeUrl);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'dashboard-tenant');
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
  ids.alice = await me(alice);
  ids.dave = await me(dave);
  // DES-002: dave submits design concepts.
  await alice
    .put(`/v1/tenants/${tenant}/members/${ids.dave}/design-roles`, { roles: ['product_designer'] })
    .expect(200);
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 2,
        maxTotalTokens: 50_000,
        maxDurationSeconds: 120,
      },
      ifm(0),
    )
    .expect(200);
  ids.agent = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'dev',
          name: 'Devi',
          roleTitle: 'Engineer',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id;
  ids.objective = (
    await alice
      .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship refunds' }, h)
      .expect(201)
  ).body.id;
  await alice
    .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: ids.objective }, ifm(1))
    .expect(200);

  // Commerce: a reviewed run, a dependent, a failed run, a manual block, a withdrawn dependency.
  t.schema = await task('Schema', { reviewerUserId: ids.alice });
  t.api = await task('API');
  await dave
    .post(`/v1/tasks/${t.api.id}/dependencies`, { dependsOnTaskId: t.schema.id, reason: 'x' }, h)
    .expect(201);
  t.flaky = await task('Flaky');
  t.parked = await task('Parked');
  t.withdrawn = await task('Withdrawn');
  t.docs = await task('Docs');
  await dave
    .post(
      `/v1/tasks/${t.docs.id}/dependencies`,
      { dependsOnTaskId: t.withdrawn.id, reason: 'x' },
      h,
    )
    .expect(201);

  await move(t.schema, 'ready');
  model = new ScriptedModel(() => ({ content: 'done', promptTokens: 300, completionTokens: 45 }));
  runs.schema = await runTo(t.schema.id, 'succeeded');

  await move(t.flaky, 'ready');
  model = new ScriptedModel(() => ({ toolCalls: [call('task_details')] }));
  runs.flaky = await runTo(t.flaky.id, 'failed');

  const parkedReady = await move(t.parked, 'ready');
  await move(parkedReady, 'blocked', 'Waiting for legal sign-off');
  await move(t.withdrawn, 'cancelled', 'Out of scope');

  // Analytics asks Commerce for a capability; its integration task is blocked by the request.
  t.integrate = await task('Integrate refunds', {}, p.analyticsProject);
  cr = CapabilityRequest.parse(
    (
      await dave
        .post(
          `/v1/companies/${p.company}/capability-requests`,
          {
            requesterProjectId: p.analyticsProject,
            consumerApplicationId: p.analyticsApp,
            providerApplicationId: p.commerceApp,
            title: 'Refund totals',
            requestedOutcome: 'Net revenue per order.',
            acceptanceCriteria: ['refundedCents present'],
            inspectedVersionIds: [p.ordersV1],
            gapEvidence: 'No refunds in 1.0.0.',
            targetEnvironment: 'staging',
            dataClassification: 'internal',
            blockedTaskIds: [t.integrate.id],
          },
          h,
        )
        .expect(201)
    ).body,
  );
  cr = CapabilityRequest.parse(
    (
      await alice
        .post(
          `/v1/capability-requests/${cr.id}/actions`,
          { action: 'triage', reason: 'looking' },
          ifm(cr.version),
        )
        .expect(200)
    ).body,
  );

  // Bob's tenant, for cross-tenant probes.
  ids.bobTenant = await createTenant(bob, 'dashboard-other');
  bh = { 'X-Tenant-Id': ids.bobTenant };
  const bc = (
    await bob.post(`/v1/tenants/${ids.bobTenant}/companies`, { slug: 'other-co', name: 'O' })
  ).body.id;
  ids.bobProject = (
    await bob.post(`/v1/companies/${bc}/projects`, { slug: 'their-proj', name: 'T' }, bh)
  ).body.id;
  ids.bobTask = (
    await bob.post(`/v1/projects/${ids.bobProject}/tasks`, { title: 'T' }, bh)
  ).body.id;
  ids.bobRequirement = (
    await bob.post(`/v1/projects/${ids.bobProject}/requirements`, { statement: 'Theirs' }, bh)
  ).body.id;
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 120_000);
afterAll(async () => {
  await stopNative(native?.child);
  await worker.stop();
  await api.close();
  await db.drop();
});

describe('project dashboard (WORK-001)', () => {
  it('counts match the seeded flows', async () => {
    const d = await dashboard();
    expect(d.project).toMatchObject({ id: p.commerceProject, name: 'Commerce' });
    expect(d.objective).toMatchObject({ id: ids.objective, title: 'Ship refunds' });
    expect(d.counts).toEqual({
      tasksByState: { in_review: 1, proposed: 2, failed: 1, blocked: 1, cancelled: 1 },
      // Only Parked is in state `blocked`; API waits and Flaky failed (see the blockers list).
      blocked: 1,
      openCapabilityRequests: 1,
      pendingReviews: 1,
      runs: 2,
    });
    // Usage is the sum of the run records, not an estimate.
    const read = async (id: string) =>
      AgentRun.parse((await alice.get(`/v1/agent-runs/${id}`, h).expect(200)).body).usage;
    const [a, b] = [await read(runs.schema.id), await read(runs.flaky.id)];
    expect(a).toEqual({
      steps: 1,
      toolCalls: 0,
      promptTokens: 300,
      completionTokens: 45,
      costMicros: 0,
    });
    expect(d.usage).toEqual({
      steps: a.steps + b.steps,
      toolCalls: a.toolCalls + b.toolCalls,
      promptTokens: a.promptTokens + b.promptTokens,
      completionTokens: a.completionTokens + b.completionTokens,
      costMicros: a.costMicros + b.costMicros,
    });
  });

  it('lists each blocker with its reason and who acts next', async () => {
    const d = await dashboard();
    const by = Object.fromEntries(d.blockers.map((x) => [x.task.title, x.reasons]));
    expect(Object.keys(by).sort()).toEqual(['API', 'Flaky', 'Parked']);
    // Each entry carries the task's real state: API is waiting, not blocked.
    expect(Object.fromEntries(d.blockers.map((x) => [x.task.title, x.task.state]))).toEqual({
      API: 'proposed',
      Flaky: 'failed',
      Parked: 'blocked',
    });
    // A cancelled dependency is withdrawn work: Docs is not blocked.
    expect(by.Docs).toBeUndefined();
    expect(by.API).toEqual([
      expect.objectContaining({
        kind: 'dependency',
        task: {
          id: t.schema.id,
          title: 'Schema',
          state: 'in_review',
          projectId: p.commerceProject,
        },
        owner: { type: 'user', userId: ids.alice },
      }),
    ]);
    expect(by.Flaky).toEqual([
      expect.objectContaining({
        kind: 'failed_run',
        run: expect.objectContaining({ id: runs.flaky.id, outcome: 'budget_exhausted' }),
        owner: { type: 'user', userId: ids.alice },
      }),
    ]);
    expect(by.Parked).toEqual([
      expect.objectContaining({
        kind: 'manual',
        reason: 'Waiting for legal sign-off',
        owner: { type: 'user', userId: ids.alice },
      }),
    ]);
  });

  it('shows capability requests on both sides with the provider as next owner', async () => {
    const provider = await dashboard();
    expect(provider.capabilityRequests.asConsumer).toEqual([]);
    expect(provider.capabilityRequests.asProvider).toEqual([
      expect.objectContaining({
        id: cr.id,
        state: 'triage',
        counterpartProjectId: p.analyticsProject,
        counterpartProjectName: 'Analytics',
      }),
    ]);
    const consumer = await dashboard(p.analyticsProject, carol);
    expect(consumer.capabilityRequests.asConsumer.map((x) => x.id)).toEqual([cr.id]);
    expect(consumer.counts.blocked).toBe(1);
    expect(consumer.blockers).toEqual([
      {
        task: { id: t.integrate.id, title: 'Integrate refunds', state: 'blocked' },
        reasons: [
          expect.objectContaining({
            kind: 'capability_request',
            request: { id: cr.id, title: 'Refund totals', state: 'triage' },
            owner: { type: 'project', projectId: p.commerceProject, projectName: 'Commerce' },
          }),
        ],
      },
    ]);
  });

  it('lists recent runs newest first and pending reviews', async () => {
    const d = await dashboard();
    expect(d.recentRuns.map((r) => [r.id, r.state, r.outcome])).toEqual([
      [runs.flaky.id, 'failed', 'budget_exhausted'],
      [runs.schema.id, 'succeeded', 'completed_unverified'],
    ]);
    expect(d.recentRuns[1]).toMatchObject({ taskTitle: 'Schema', agentName: 'Devi' });
    expect(d.pendingReviews).toEqual([
      // The creator rides along so clients never offer someone a review of their own work.
      expect.objectContaining({
        kind: 'task',
        id: t.schema.id,
        reviewerUserId: ids.alice,
        createdBy: ids.dave,
      }),
    ]);
  });
});

const html = (title: string) =>
  `<!doctype html><html lang="en"><head><title>${title}</title></head><body><main><h1>${title}</h1><p>Refund summary.</p></main></body></html>`;

describe('pending design reviews (WORK-001)', () => {
  it('a brief waits for review only while it has a concept nobody has reviewed', async () => {
    const brief = (
      await dave
        .post(
          `/v1/projects/${p.commerceProject}/design-briefs`,
          {
            title: 'Refund screen',
            problem: 'Support cannot see refunds.',
            audience: 'Support staff',
            journeys: ['Find a refund'],
            acceptanceCriteria: ['Refund total is visible'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    const submit = async (title: string) =>
      (
        await dave
          .post(
            `/v1/design-briefs/${brief}/concepts`,
            { title, rationale: 'An option', html: html(title) },
            h,
          )
          .expect(201)
      ).body.id as string;
    const pending = async () => {
      const d = await dashboard();
      return {
        briefs: d.pendingReviews.filter((r) => r.kind === 'design_brief').map((r) => r.id),
        creators: d.pendingReviews.filter((r) => r.kind === 'design_brief').map((r) => r.createdBy),
        count: d.counts.pendingReviews,
      };
    };
    expect(await pending()).toEqual({ briefs: [], creators: [], count: 1 });
    const ledger = await submit('Ledger');
    expect(await pending()).toEqual({ briefs: [brief], creators: [ids.dave], count: 2 });
    await alice
      .post(
        `/v1/design-briefs/${brief}/reviews`,
        { conceptId: ledger, decision: 'changes_requested', notes: 'Too dense' },
        ifm(1),
      )
      .expect(201);
    // Every concept has a review: nothing waits.
    expect(await pending()).toEqual({ briefs: [], creators: [], count: 1 });
    await submit('Cards');
    expect(await pending()).toEqual({ briefs: [brief], creators: [ids.dave], count: 2 });
  });
});

describe('project timeline (WORK-001)', () => {
  const page = async (q = '') => {
    const path = `/v1/projects/${p.commerceProject}/timeline${q}`;
    const [firstApiResponse, rust] = await Promise.all(
      [alice, client(native.publicUrl, 'alice@alpha.test')].map((who) =>
        who.get(path, h).expect(200),
      ),
    );
    expect(rust.text).toBe(firstApiResponse.text);
    expect(rust.headers.etag).toBe(firstApiResponse.headers.etag);
    return TimelinePage.parse(rust.body);
  };

  it('merges transitions, run state changes and capability decisions, newest first', async () => {
    const all = await page('?limit=100');
    expect(all.nextCursor).toBeNull();
    const kinds = new Set(all.items.map((i) => i.kind));
    expect([...kinds].sort()).toEqual([
      'capability_decision',
      'design_review',
      'run_state',
      'task_transition',
    ]);
    expect(all.items.find((i) => i.kind === 'design_review')).toMatchObject({
      actorType: 'human',
      actorId: ids.alice,
      subject: { type: 'design_brief' },
    });
    for (let i = 1; i < all.items.length; i++)
      expect(all.items[i - 1]!.at >= all.items[i]!.at).toBe(true);
    const cancel = all.items.find(
      (i) => i.kind === 'task_transition' && i.subject.id === t.withdrawn.id,
    );
    expect(cancel).toMatchObject({ actorType: 'human', actorId: ids.alice });
    expect(cancel?.summary).toContain('Out of scope');
    const runEvents = all.items.filter((i) => i.subject.id === runs.flaky.id);
    expect(runEvents.length).toBeGreaterThanOrEqual(2);
    expect(
      all.items.filter((i) => i.kind === 'capability_decision').map((i) => i.subject.id),
    ).toContain(cr.id);
  });

  it('pages with an opaque cursor without gaps or duplicates', async () => {
    const all = await page('?limit=100');
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const next: ReturnType<typeof TimelinePage.parse> = await page(
        `?limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );
      expect(next.items.length).toBeLessThanOrEqual(4);
      walked.push(...next.items.map((i) => i.id));
      cursor = next.nextCursor;
    } while (cursor);
    expect(walked).toEqual(all.items.map((i) => i.id));
    // A cursor is bound to its project and cannot be forged.
    const first = await page('?limit=2');
    await alice
      .get(
        `/v1/projects/${p.analyticsProject}/timeline?cursor=${encodeURIComponent(first.nextCursor!)}`,
        h,
      )
      .expect(400);
    const rust = client(native.publicUrl, 'alice@alpha.test');
    await rust
      .get(
        `/v1/projects/${p.analyticsProject}/timeline?cursor=${encodeURIComponent(first.nextCursor!)}`,
        h,
      )
      .expect(400);
    await rust.get(`/v1/projects/${p.commerceProject}/timeline?cursor=abc.def`, h).expect(400);
    await client(native.publicUrl, 'bob@beta.test')
      .get(`/v1/projects/${p.commerceProject}/timeline`, bh)
      .expect(404);
    await alice.get(`/v1/projects/${p.commerceProject}/timeline?cursor=abc.def`, h).expect(400);
  });
});

describe('requirements and traceability (WORK-004)', () => {
  let r1: ReturnType<typeof Requirement.parse>;
  let r2: ReturnType<typeof Requirement.parse>;
  let link: ReturnType<typeof RequirementLink.parse>;
  const create = (statement: string, project = p.commerceProject, who = dave) =>
    who.post(`/v1/projects/${project}/requirements`, { statement, rationale: 'why' }, h);
  const trace = async (id: string) =>
    RequirementTrace.parse((await carol.get(`/v1/requirements/${id}/trace`, h).expect(200)).body);

  const listRequirements = async () => {
    const path = `/v1/projects/${p.commerceProject}/requirements`;
    const [firstApiResponse, rust] = await Promise.all(
      [carol, client(native.publicUrl, 'carol@alpha.test')].map((who) =>
        who.get(path, h).expect(200),
      ),
    );
    expect(rust.text).toBe(firstApiResponse.text);
    expect(rust.headers.etag).toBe(firstApiResponse.headers.etag);
    return RequirementList.parse(rust.body);
  };

  it('numbers requirements REQ-n per project; creates are idempotent', async () => {
    r1 = Requirement.parse(
      (await create('Orders expose refunds').set('Idempotency-Key', 'req-create-0001').expect(201))
        .body,
    );
    const replay = await create(
      'Orders expose refunds',
      p.commerceProject,
      client(native.publicUrl, 'dave@alpha.test'),
    )
      .set('Idempotency-Key', 'req-create-0001')
      .expect(201);
    expect(replay.body.id).toBe(r1.id);
    const rustMember = client(native.publicUrl, 'dave@alpha.test');
    const nativeCreate = await create('Refunds are audited', p.commerceProject, rustMember)
      .set('Idempotency-Key', 'req-create-0002')
      .expect(201);
    r2 = Requirement.parse(nativeCreate.body);
    const retried = await create('Refunds are audited')
      .set('Idempotency-Key', 'req-create-0002')
      .expect(201);
    expect(retried.body).toEqual(r2);
    expect(nativeCreate.headers.etag).toBe(retried.headers.etag);
    const other = Requirement.parse(
      (await create('Insights show net revenue', p.analyticsProject).expect(201)).body,
    );
    expect([r1.key, r2.key, other.key]).toEqual(['REQ-1', 'REQ-2', 'REQ-1']);
    expect(r1).toMatchObject({ status: 'draft', version: 1, createdBy: ids.dave });
    await create('auditor', p.commerceProject, carol).expect(403);
    const list = await listRequirements();
    expect(list.items.map((x) => [x.key, x.trace, x.linkCount])).toEqual([
      ['REQ-1', 'unverified', 0],
      ['REQ-2', 'unverified', 0],
    ]);
  });

  it('updates with If-Match and enforces the status rules', async () => {
    const rustMember = client(native.publicUrl, 'dave@alpha.test');
    await rustMember.patch(`/v1/requirements/${r2.id}`, { rationale: 'x' }, h).expect(428);
    await rustMember.patch(`/v1/requirements/${r2.id}`, { rationale: 'x' }, ifm(9)).expect(412);
    await carol.patch(`/v1/requirements/${r2.id}`, { rationale: 'x' }, ifm(1)).expect(403);
    const agreed = Requirement.parse(
      (
        await rustMember
          .patch(`/v1/requirements/${r2.id}`, { status: 'agreed' }, ifm(1))
          .expect(200)
      ).body,
    );
    expect(agreed).toMatchObject({ status: 'agreed', version: 2 });
    // An agreed statement is frozen; going back to draft is illegal.
    await rustMember
      .patch(`/v1/requirements/${r2.id}`, { statement: 'changed' }, ifm(2))
      .expect(409);
    await rustMember.patch(`/v1/requirements/${r2.id}`, { status: 'draft' }, ifm(2)).expect(409);
    // ADR-0111: superseding goes through Replace or Drop, with a reason, never a bare status.
    await rustMember
      .patch(`/v1/requirements/${r2.id}`, { status: 'superseded' }, ifm(2))
      .expect(409);
    const superseded = Requirement.parse(
      (
        await dave
          .post(
            `/v1/requirements/${r2.id}/supersede`,
            { kind: 'drop', reason: 'Out of scope' },
            ifm(2),
          )
          .expect(200)
      ).body.requirement,
    );
    await rustMember
      .patch(`/v1/requirements/${r2.id}`, { rationale: 'late' }, ifm(superseded.version))
      .expect(409);
    await dave
      .post(`/v1/requirements/${r2.id}/links`, { subjectType: 'task', subjectId: t.schema.id }, h)
      .expect(409);
  });

  it('links work, refuses foreign or missing subjects, and removes links', async () => {
    const rustMember = client(native.publicUrl, 'dave@alpha.test');
    link = RequirementLink.parse(
      (
        await rustMember
          .post(
            `/v1/requirements/${r1.id}/links`,
            { subjectType: 'task', subjectId: t.schema.id },
            h,
          )
          .set('Idempotency-Key', 'req-link-0001')
          .expect(201)
      ).body,
    );
    const replay = await dave
      .post(`/v1/requirements/${r1.id}/links`, { subjectType: 'task', subjectId: t.schema.id }, h)
      .set('Idempotency-Key', 'req-link-0001')
      .expect(201);
    expect(replay.body).toEqual(link);
    await rustMember
      .post(`/v1/requirements/${r1.id}/links`, { subjectType: 'task', subjectId: t.schema.id }, h)
      .expect(409);
    await rustMember
      .post(`/v1/requirements/${r1.id}/links`, { subjectType: 'task', subjectId: ids.bobTask }, h)
      .expect(404);
    await rustMember
      .post(
        `/v1/requirements/${r1.id}/links`,
        { subjectType: 'interface_version', subjectId: t.schema.id },
        h,
      )
      .expect(404);
    await rustMember
      .post(
        `/v1/requirements/${r1.id}/links`,
        { subjectType: 'pull_req', subjectId: t.schema.id },
        h,
      )
      .expect(400);
    await rustMember
      .post(
        `/v1/requirements/${r1.id}/links`,
        { subjectType: 'pull_request', subjectId: t.schema.id },
        h,
      )
      .expect(404);
    const iv = RequirementLink.parse(
      (
        await rustMember
          .post(
            `/v1/requirements/${r1.id}/links`,
            { subjectType: 'interface_version', subjectId: p.ordersV1 },
            h,
          )
          .expect(201)
      ).body,
    );
    await carol.delete(`/v1/requirements/${r1.id}/links/${iv.id}`, h).expect(403);
    await rustMember.delete(`/v1/requirements/${r1.id}/links/${iv.id}`, h).expect(204);
    await rustMember.delete(`/v1/requirements/${r1.id}/links/${iv.id}`, h).expect(404);
    // A link id from another requirement is not found under this one.
    const r3 = Requirement.parse((await create('Refunds are idempotent').expect(201)).body);
    await rustMember.delete(`/v1/requirements/${r3.id}/links/${link.id}`, h).expect(404);
  });

  it('stays unverified until a linked task is accepted with evidence', async () => {
    let tr = await trace(r1.id);
    expect(tr.status).toBe('unverified');
    expect(tr.tasks).toEqual([
      expect.objectContaining({ linkId: link.id, id: t.schema.id, state: 'in_review' }),
    ]);
    // Accepted without evidence: still unverified.
    const cur = (await alice.get(`/v1/tasks/${t.schema.id}`, h).expect(200)).body.task;
    await move(cur, 'accepted', 'reviewed');
    tr = await trace(r1.id);
    expect(tr.tasks[0]).toMatchObject({ state: 'accepted', evidenceCount: 0 });
    expect(tr.status).toBe('unverified');
    // Arrange: the provider test result recorded against the run (the worker's evidence path).
    const ev = (
      await db.su.query<{ id: string }>(
        `INSERT INTO evidence_records (tenant_id, company_id, subject_type, subject_id, evidence_type, origin, verifier_id)
         VALUES ($1,$2,'run',$3,'provider_test','ci:commerce-tests',$4) RETURNING id`,
        [tenant, p.company, runs.schema.id, ids.alice],
      )
    ).rows[0]!.id;
    tr = await trace(r1.id);
    expect(tr.status).toBe('verified');
    expect(tr.tasks[0]?.evidenceCount).toBe(1);
    expect(tr.evidence.map((e) => [e.id, e.linkId])).toEqual([[ev, null]]);
    expect(tr.tests.map((e) => e.evidenceType)).toEqual(['provider_test']);
    const list = await listRequirements();
    expect(list.items.map((x) => [x.key, x.trace, x.linkCount])).toEqual([
      ['REQ-1', 'verified', 1],
      ['REQ-2', 'unverified', 0],
      ['REQ-3', 'unverified', 0],
    ]);
  });
});

describe('cross-tenant probes return 404', () => {
  type Probe = readonly [string, 'get' | 'post' | 'patch' | 'delete', () => string, object?];
  it.each<Probe>([
    ['GET dashboard', 'get', () => `/v1/projects/${p.commerceProject}/dashboard`],
    ['GET timeline', 'get', () => `/v1/projects/${p.commerceProject}/timeline`],
    ['GET requirements', 'get', () => `/v1/projects/${p.commerceProject}/requirements`],
    [
      'POST requirement',
      'post',
      () => `/v1/projects/${p.commerceProject}/requirements`,
      { statement: 'x' },
    ],
    ['PATCH requirement', 'patch', () => `/v1/requirements/${ids.reqA}`, { rationale: 'x' }],
    ['GET trace', 'get', () => `/v1/requirements/${ids.reqA}/trace`],
    [
      'POST link',
      'post',
      () => `/v1/requirements/${ids.reqA}/links`,
      { subjectType: 'task', subjectId: randomUUID() },
    ],
    ['DELETE link', 'delete', () => `/v1/requirements/${ids.reqA}/links/${ids.linkA}`],
  ])('%s', async (_label, method, path, body) => {
    if (!ids.reqA) {
      const list = RequirementList.parse(
        (await alice.get(`/v1/projects/${p.commerceProject}/requirements`, h).expect(200)).body,
      );
      ids.reqA = list.items[0]!.id;
      ids.linkA = RequirementTrace.parse(
        (await alice.get(`/v1/requirements/${ids.reqA}/trace`, h).expect(200)).body,
      ).tasks[0]!.linkId;
    }
    const send = (c: ApiClient, headers: Record<string, string>) => {
      if (method === 'get') return c.get(path(), headers);
      if (method === 'delete') return c.delete(path(), headers);
      return c[method](path(), body, headers);
    };
    if (_label === 'GET dashboard')
      await send(client(native.publicUrl, 'bob@beta.test'), ifm(1, bh)).expect(404);
    await send(bob, ifm(1, bh)).expect(404);
    await send(alice, ifm(1, bh)).expect(404);
  });

  it('a link to another tenant’s requirement or task is not disclosed', async () => {
    await alice
      .post(
        `/v1/requirements/${ids.bobRequirement}/links`,
        { subjectType: 'task', subjectId: t.api.id },
        h,
      )
      .expect(404);
  });
});
