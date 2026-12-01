import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  CapabilityRequest,
  ChangesPage,
  InvitationCreated,
  Task,
  TaskTransitionResult,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import {
  call,
  ScriptedModel,
  startTestWorker,
  waitForRun,
  type TestWorker,
} from '../support/runtime.js';

/**
 * Company "Changes since" (ADR-0110): one window across a company's projects, merged from task
 * transitions, run state events, pull requests, design reviews and capability decisions, with
 * a fixed upper bound per paging session. Every record is produced by real flows through the
 * public API and a real Temporal worker (TEST-ONLY scripted model); timestamps are moved with
 * the superuser only where a test needs two entries at the same instant.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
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
const taskQueue = `changes-${randomUUID()}`;
let model = new ScriptedModel(() => ({ content: 'done', promptTokens: 10, completionTokens: 5 }));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
/** Before anything below was recorded. */
const since = new Date(Date.now() - 60_000).toISOString();

type Page = ReturnType<typeof ChangesPage.parse>;
type Item = Page['items'][number];
const key = (i: Item) => `${i.source.type}:${i.source.id}`;

const task = async (title: string, project: string, extra: object = {}) =>
  Task.parse(
    (await dave.post(`/v1/projects/${project}/tasks`, { title, ...extra }, h).expect(201)).body,
  );
const current = async (id: string) =>
  Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
const move = async (id: string, to: string, reason = 'go') => {
  const t = await current(id);
  return TaskTransitionResult.parse(
    (await alice.post(`/v1/tasks/${id}/transitions`, { to, reason }, ifm(t.version)).expect(200))
      .body,
  );
};
const runTo = async (taskId: string, done: string) => {
  const run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: ids.agent }, h).expect(202)).body,
  );
  return AgentRun.parse(await waitForRun(alice, tenant, run.id, (r) => r.state === done));
};
const url = (company: string, q: Record<string, string | string[]> = {}) => {
  const sp = new URLSearchParams({ since });
  for (const [k, v] of Object.entries(q))
    for (const x of [v].flat()) {
      if (k === 'since') sp.set(k, x);
      else sp.append(k, x);
    }
  return `/v1/companies/${company}/changes?${sp}`;
};
const changes = async (q: Record<string, string | string[]> = {}, company = p.company) =>
  ChangesPage.parse((await alice.at(native.publicUrl).get(url(company, q), h).expect(200)).body);
/** Every page of one session. */
const walk = async (q: Record<string, string | string[]>, limit: number) => {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await changes({ ...q, limit: String(limit), ...(cursor ? { cursor } : {}) });
    expect(page.items.length).toBeLessThanOrEqual(limit);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
};
const ordered = (items: Item[]) => {
  for (let i = 1; i < items.length; i++) {
    const a = items[i - 1]!;
    const b = items[i]!;
    expect(
      a.at < b.at ||
        (a.at === b.at &&
          (a.source.type < b.source.type ||
            (a.source.type === b.source.type && a.source.id < b.source.id))),
    ).toBe(true);
  }
};

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'changes-tenant');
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
      { ...h, 'If-Match': '"0"' },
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

  // Commerce: a task whose first run fails, is recovered and accepted by its reviewer.
  ids.checkout = (await task('Checkout', p.commerceProject, { reviewerUserId: ids.alice })).id;
  await move(ids.checkout, 'ready');
  model = new ScriptedModel(() => ({ toolCalls: [call('task_details')] }));
  ids.failedRun = (await runTo(ids.checkout, 'failed')).id;
  expect((await current(ids.checkout)).state).toBe('failed');
  await move(ids.checkout, 'ready', 'Retry with a smaller step budget');
  model = new ScriptedModel(() => ({ content: 'done', promptTokens: 10, completionTokens: 5 }));
  ids.goodRun = (await runTo(ids.checkout, 'succeeded')).id;
  expect((await current(ids.checkout)).state).toBe('in_review');
  await move(ids.checkout, 'accepted', 'Looks right');

  // Analytics: a plain transition, and a capability request it makes of Commerce.
  ids.report = (await task('Report', p.analyticsProject)).id;
  await move(ids.report, 'ready');
  ids.quiet = (
    await alice
      .post(`/v1/companies/${p.company}/projects`, { slug: 'quiet', name: 'Quiet' }, h)
      .expect(201)
  ).body.id;
  ids.integrate = (await task('Integrate refunds', p.analyticsProject)).id;
  let cr = CapabilityRequest.parse(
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
            blockedTaskIds: [ids.integrate],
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
  ids.request = cr.id;

  // A second company in the same tenant, with its own project and change.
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

  // Bob's tenant, for cross-tenant probes.
  ids.bobTenant = await createTenant(bob, 'changes-other');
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
  await worker.stop();
  await api.close();
  await db.drop();
});

describe('company changes since (ADR-0110)', () => {
  it('shows a failed run, its recovery and the acceptance in order while My Work is empty', async () => {
    const queue = WorkQueuePage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?company=${p.company}`)
          .expect(200)
      ).body,
    );
    expect(
      queue.items.filter(
        (i) => i.record.id === ids.checkout || [ids.failedRun, ids.goodRun].includes(i.runId ?? ''),
      ),
    ).toEqual([]);

    const all = await changes({ project: p.commerceProject, limit: '100' });
    expect(all.nextCursor).toBeNull();
    const seq = all.items.filter((i) => i.task?.id === ids.checkout);
    ordered(seq);
    const steps = seq.map((i) =>
      i.detail.kind === 'task_transition'
        ? `${i.detail.from}>${i.detail.to}`
        : i.detail.kind === 'run_outcome'
          ? `run:${i.detail.outcome}`
          : i.detail.kind,
    );
    // The milestones appear in this order (other entries may sit between them).
    const milestones = [
      'proposed>ready',
      'run_queued',
      // The scripted model keeps calling a tool until the run's step budget ends it.
      'run:budget_exhausted',
      'running>failed',
      'failed>ready',
      'run_queued',
      'run:completed_unverified',
      'running>in_review',
      'in_review>accepted',
    ];
    let at = -1;
    for (const m of milestones) {
      const next = steps.indexOf(m, at + 1);
      expect(next, `${m} after position ${at} in ${steps.join(', ')}`).toBeGreaterThan(at);
      at = next;
    }
    // The run's recorded outcome and the person's acceptance are distinct entries.
    const outcome = seq.find(
      (i) => i.detail.kind === 'run_outcome' && i.detail.runId === ids.goodRun,
    );
    expect(outcome).toMatchObject({
      kind: 'run_outcome',
      actorType: 'agent',
      actorId: ids.agent,
      source: { type: 'run_event' },
      subject: { type: 'agent_run', id: ids.goodRun },
      project: { id: p.commerceProject, name: 'Commerce' },
    });
    const failed = seq.find(
      (i) => i.detail.kind === 'run_outcome' && i.detail.runId === ids.failedRun,
    );
    expect(failed?.detail).toMatchObject({ outcome: 'budget_exhausted', agentName: 'Devi' });
    const accepted = seq.find(
      (i) => i.detail.kind === 'task_transition' && i.detail.to === 'accepted',
    );
    expect(accepted).toMatchObject({
      kind: 'task_transition',
      actorType: 'human',
      actorId: ids.alice,
      source: { type: 'task_transition' },
      subject: { type: 'task', id: ids.checkout, title: 'Checkout' },
      task: { id: ids.checkout, title: 'Checkout', state: 'accepted' },
      detail: { reason: 'Looks right' },
    });
    const recovery = seq.find(
      (i) => i.detail.kind === 'task_transition' && i.detail.from === 'failed',
    );
    expect(recovery?.detail).toMatchObject({ reason: 'Retry with a smaller step budget' });
    // An auditor reads the same view.
    const audited = ChangesPage.parse(
      (
        await carol
          .at(native.publicUrl)
          .get(url(p.company, { project: p.commerceProject, limit: '100' }), h)
          .expect(200)
      ).body,
    );
    expect(audited.items.map(key)).toEqual(all.items.map(key));
  });

  it('orders equal timestamps across projects deterministically and pages without gaps', async () => {
    const full = await changes({ limit: '100' });
    const a = full.items.find((i) => i.task?.id === ids.checkout && i.kind === 'task_transition')!;
    const b = full.items.find((i) => i.task?.id === ids.report && i.kind === 'task_transition')!;
    expect(a.project.id).not.toBe(b.project.id);
    // Arrange: both transitions recorded at the same instant (immutable rows; superuser only).
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `UPDATE task_transitions SET created_at = (SELECT created_at FROM task_transitions WHERE id = $1) WHERE id = $2`,
        [a.source.id, b.source.id],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const all = await changes({ limit: '100' });
    ordered(all.items);
    const tied = all.items.filter((i) => [a.source.id, b.source.id].includes(i.source.id));
    expect(tied).toHaveLength(2);
    expect(tied[0]!.at).toBe(tied[1]!.at);
    expect(tied.map((i) => i.source.id)).toEqual([a.source.id, b.source.id].sort());
    // One at a time, and twice in a row: the same entries in the same order.
    expect((await walk({}, 1)).map(key)).toEqual(all.items.map(key));
    expect((await walk({}, 3)).map(key)).toEqual(all.items.map(key));
    expect(new Set(all.items.map(key)).size).toBe(all.items.length);
  });

  it('keeps a paging session to its upper bound when a new change arrives between pages', async () => {
    const before = (await changes({ limit: '100' })).items.map(key);
    const first = await changes({ limit: '2' });
    expect(first.nextCursor).not.toBeNull();
    await move(ids.report, 'blocked', 'Waiting for data access');
    const moved = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM task_transitions WHERE task_id = $1 AND to_state = 'blocked'`,
        [ids.report],
      )
    ).rows[0]!;
    const rest: Item[] = [];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await changes({ limit: '2', cursor });
      expect(page.window).toEqual(first.window);
      rest.push(...page.items);
      cursor = page.nextCursor;
    }
    const session = [...first.items, ...rest].map(key);
    expect(session).toEqual(before);
    expect(session).not.toContain(`task_transition:${moved.id}`);
    // A new session sees it.
    const fresh = await changes({ limit: '100' });
    expect(fresh.items.map(key)).toContain(`task_transition:${moved.id}`);
    expect(fresh.window.until > first.window.until).toBe(true);
  });

  it('shows a capability decision between two projects once, under either project filter', async () => {
    const decisions = (
      await db.su.query<{ id: string }>(
        `SELECT id FROM capability_decisions WHERE request_id = $1 ORDER BY created_at, id`,
        [ids.request],
      )
    ).rows.map((r) => r.id);
    expect(decisions.length).toBeGreaterThanOrEqual(2);
    for (const filter of [
      {},
      { project: p.analyticsProject },
      { project: p.commerceProject },
      { project: [p.analyticsProject, p.commerceProject] },
    ]) {
      const items = (await changes({ ...filter, limit: '100' })).items.filter(
        (i) => i.kind === 'capability_decision',
      );
      expect(items.map((i) => i.source.id)).toEqual(decisions);
      expect(items[0]).toMatchObject({
        source: { type: 'capability_decision' },
        subject: { type: 'capability_request', id: ids.request, title: 'Refund totals' },
        project: { id: p.analyticsProject, name: 'Analytics' },
        counterpartProject: { id: p.commerceProject, name: 'Commerce' },
        task: null,
      });
    }
    // Filters narrow everything else to the chosen projects.
    const analytics = await changes({ project: p.analyticsProject, limit: '100' });
    for (const i of analytics.items)
      if (i.kind !== 'capability_decision') expect(i.project.id).toBe(p.analyticsProject);
    expect(analytics.items.some((i) => i.task?.id === ids.checkout)).toBe(false);
  });

  it('returns an empty window, and a project with no changes, as empty', async () => {
    const now = new Date(Date.now() - 1).toISOString();
    const empty = ChangesPage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(url(p.company, { since: now }), h)
          .expect(200)
      ).body,
    );
    expect(empty).toMatchObject({ items: [], nextCursor: null, window: { since: now } });
    const quiet = await changes({ project: ids.quiet });
    expect(quiet.items).toEqual([]);
    expect(quiet.nextCursor).toBeNull();
  });

  it('keeps a second company in the same tenant apart', async () => {
    const acme = await changes({ limit: '100' });
    expect(acme.items.some((i) => i.task?.id === ids.otherTask)).toBe(false);
    expect(acme.items.every((i) => i.project.id !== ids.otherProject)).toBe(true);
    const globex = await changes({ limit: '100' }, ids.otherCompany);
    expect(globex.items.length).toBeGreaterThan(0);
    expect(globex.items.every((i) => i.project.id === ids.otherProject)).toBe(true);
    // Naming the other company's project under this one is not found, alone or with one of ours.
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { project: ids.otherProject }), h)
      .expect(404);
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { project: [p.commerceProject, ids.otherProject] }), h)
      .expect(404);
    // A cursor from one company does not continue another's session.
    const first = await changes({ limit: '1' });
    const r = await alice
      .at(native.publicUrl)
      .get(url(ids.otherCompany, { limit: '1', cursor: first.nextCursor! }), h)
      .expect(400);
    expect(r.body.code).toBe('invalid_cursor');
  });

  it('binds a cursor to its window and filter, and validates the window', async () => {
    const first = await changes({ limit: '1' });
    const cursor = first.nextCursor!;
    for (const q of [
      { limit: '1', cursor, project: p.commerceProject },
      { limit: '1', cursor, since: new Date(Date.parse(since) + 1000).toISOString() },
      { limit: '1', cursor: 'abc.def' },
      { limit: '1', cursor: `${cursor}x` },
    ]) {
      const r = await alice.at(native.publicUrl).get(url(p.company, q), h).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    }
    for (const s of [
      new Date(Date.now() + 3_600_000).toISOString(),
      new Date(Date.now() - 91 * 86_400_000).toISOString(),
      'yesterday',
    ]) {
      const r = await alice
        .at(native.publicUrl)
        .get(url(p.company, { since: s }), h)
        .expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    await alice.at(native.publicUrl).get(`/v1/companies/${p.company}/changes`, h).expect(400);
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { project: 'nope' }), h)
      .expect(400);
    await alice
      .at(native.publicUrl)
      .get(url(p.company, { extra: '1' }), h)
      .expect(400);
  });

  it('is not disclosed to another tenant, a suspended member or an unknown company', async () => {
    await bob.at(native.publicUrl).get(url(p.company), bh).expect(404);
    await bob.at(native.publicUrl).get(url(p.company), h).expect(404);
    await alice.at(native.publicUrl).get(url(ids.bobCompany), h).expect(404);
    await alice.at(native.publicUrl).get(url(randomUUID()), h).expect(404);
    await api.anon.at(native.publicUrl).get(url(p.company), h).expect(401);
    await dave.at(native.publicUrl).get(url(p.company), h).expect(200);
    await db.su.query(
      `UPDATE memberships SET state = 'suspended' WHERE user_id = $1 AND tenant_id = $2`,
      [ids.dave, tenant],
    );
    try {
      await dave.at(native.publicUrl).get(url(p.company), h).expect(404);
    } finally {
      await db.su.query(
        `UPDATE memberships SET state = 'active' WHERE user_id = $1 AND tenant_id = $2`,
        [ids.dave, tenant],
      );
    }
  });
});
