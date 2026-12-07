import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ChangeReviewResult,
  ChangesPage,
  CoworkWorkPage,
  InvitationCreated,
  RunEventList,
  Task,
} from '@aicos/contracts';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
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
 * Cowork 03 (docs/design/cowork/DECISIONS.md §4): the company work inbox and the Changes run
 * entries it links from. Every task, transition, run and event is produced by real flows through
 * the public API and a real Temporal worker (TEST-ONLY scripted model). The superuser only moves
 * timestamps (equal instants) and lengthens one run's timeline past the first inspector page by
 * copying that run's own MODEL_REQUESTED event, so an exact link beyond page one can be checked.
 */
let db: TestDatabase;
let api: RustTestApi;
/** The same database behind an API whose task queue nobody polls: its runs stay queued. */
let idle: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const taskQueue = `cowork-work-${randomUUID()}`;
let model = new ScriptedModel(() => ({ content: 'done', promptTokens: 10, completionTokens: 5 }));
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const me = async (c: ApiClient) => (await c.get('/v1/me').expect(200)).body.id as string;
const since = new Date(Date.now() - 60_000).toISOString();

type Page = ReturnType<typeof CoworkWorkPage.parse>;
type Item = Page['items'][number];
type Changes = ReturnType<typeof ChangesPage.parse>;
type Change = Changes['items'][number];

const task = async (title: string, project = p.commerceProject) =>
  Task.parse(
    (
      await alice
        .post(`/v1/projects/${project}/tasks`, { title, reviewerUserId: ids.alice }, h)
        .expect(201)
    ).body,
  );
const current = async (id: string) =>
  Task.parse((await alice.get(`/v1/tasks/${id}`, h).expect(200)).body.task);
const move = async (id: string, to: string, reason = 'go') => {
  const t = await current(id);
  await alice.post(`/v1/tasks/${id}/transitions`, { to, reason }, ifm(t.version)).expect(200);
};
const runTo = async (taskId: string, done: string) => {
  const run = AgentRun.parse(
    (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId: ids.agent }, h).expect(202)).body,
  );
  return AgentRun.parse(await waitForRun(alice, tenant, run.id, (r) => r.state === done));
};
const workUrl = (q: Record<string, string> = {}, company = p.company) =>
  `/v1/companies/${company}/cowork/work?${new URLSearchParams(q)}`;
const work = async (q: Record<string, string> = {}, who = alice) =>
  CoworkWorkPage.parse((await who.get(workUrl(q), h).expect(200)).body);
const walkWork = async (q: Record<string, string>, limit: number) => {
  const out: Item[] = [];
  let cursor: string | null = null;
  do {
    const page: Page = await work({ ...q, limit: String(limit), ...(cursor ? { cursor } : {}) });
    expect(page.items.length).toBeLessThanOrEqual(limit);
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
};
const changesUrl = (q: Record<string, string> = {}) =>
  `/v1/companies/${p.company}/changes?${new URLSearchParams({ since, ...q })}`;
const changes = async (q: Record<string, string> = {}) =>
  ChangesPage.parse((await alice.get(changesUrl(q), h).expect(200)).body);
const walkChanges = async (q: Record<string, string>, limit: number) => {
  const out: Change[] = [];
  let cursor: string | null = null;
  do {
    const page: Changes = await changes({
      ...q,
      limit: String(limit),
      ...(cursor ? { cursor } : {}),
    });
    out.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return out;
};
const key = (i: Change) => `${i.source.type}:${i.source.id}`;
const runEntries = (items: Change[], runId: string) =>
  items.filter(
    (i) =>
      (i.detail.kind === 'run_queued' ||
        i.detail.kind === 'run_started' ||
        i.detail.kind === 'run_outcome') &&
      i.detail.runId === runId,
  );
/** The inspector page a place names, read through the public run events API. */
const pageAt = async (runId: string, after: number) =>
  RunEventList.parse(
    (await alice.get(`/v1/agent-runs/${runId}/events?after=${after}`, h).expect(200)).body,
  );
const seqOf = async (eventId: string) =>
  (await db.su.query<{ seq: number }>(`SELECT seq FROM run_events WHERE id = $1`, [eventId]))
    .rows[0]!.seq;
const placeOf = (d: Change['detail']) =>
  d.kind === 'run_queued' || d.kind === 'run_started' || d.kind === 'run_outcome'
    ? d.place
    : undefined;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  idle = await startRustApi(db, { taskQueue: `cowork-idle-${randomUUID()}` });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  tenant = await createTenant(alice, 'cowork-work');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  ids.alice = await me(alice);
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
          slug: 'ada',
          name: 'Ada',
          roleTitle: 'Analyst',
          instructions: 'Do the task.',
          allowedTools: ['task_details'],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id;

  // Completed, awaiting review: the run finished; nobody has accepted it yet.
  ids.review = (await task('Summarize orders')).id;
  await move(ids.review, 'ready');
  ids.reviewRun = (await runTo(ids.review, 'succeeded')).id;
  // Completed, then accepted by a person.
  ids.accepted = (await task('Export orders')).id;
  await move(ids.accepted, 'ready');
  ids.acceptedRun = (await runTo(ids.accepted, 'succeeded')).id;
  await move(ids.accepted, 'accepted', 'Matches the criteria');
  // Failed: the scripted model keeps calling a tool until the step budget ends the run.
  ids.failed = (await task('Reconcile refunds', p.analyticsProject)).id;
  await move(ids.failed, 'ready');
  model = new ScriptedModel(() => ({ toolCalls: [call('task_details')] }));
  ids.failedRun = (await runTo(ids.failed, 'failed')).id;
  model = new ScriptedModel(() => ({ content: 'done', promptTokens: 10, completionTokens: 5 }));
  // Queued: a run nobody has picked up, so no start was recorded.
  ids.queued = (await task('Publish refund report')).id;
  await move(ids.queued, 'ready');
  ids.queuedRun = AgentRun.parse(
    (
      await (
        await idle.as('alice@alpha.test')
      )
        .post(`/v1/tasks/${ids.queued}/runs`, { agentId: ids.agent }, h)
        .expect(202)
    ).body,
  ).id;
  // Proposed, never moved: no transition into its state exists.
  ids.proposed = (await task('Rank export markets')).id;

  // A second company in the same tenant.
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
  for (const [k, v] of Object.entries(ids)) if (!v) throw new Error(`setup failed for ${k}`);
}, 240_000);
afterAll(async () => {
  await worker?.stop();
  await idle?.close();
  await api?.close();
  await db?.drop();
});

describe('cowork work inbox', () => {
  it('lists open work in state order with each task’s recorded entry and latest run', async () => {
    const page = await work();
    expect(page.nextCursor).toBeNull();
    const by = new Map(page.items.map((i) => [i.task.id, i]));
    expect(page.items.map((i) => i.task.state)).toEqual([
      'failed',
      'in_review',
      'running',
      'proposed',
    ]);
    expect(page.items.some((i) => i.task.id === ids.otherTask)).toBe(false);
    expect(by.has(ids.accepted)).toBe(false);
    expect(page.counts).toEqual([
      { state: 'failed', count: 1 },
      { state: 'blocked', count: 0 },
      { state: 'in_review', count: 1 },
      { state: 'running', count: 1 },
      { state: 'ready', count: 0 },
      { state: 'proposed', count: 1 },
    ]);

    // Completed, awaiting review: the finished run is not an acceptance.
    const review = by.get(ids.review)!;
    expect(review.latestRun).toMatchObject({
      id: ids.reviewRun,
      agent: { id: ids.agent, name: 'Ada' },
      state: 'succeeded',
      outcome: 'completed_unverified',
    });
    expect(review.entered).not.toBeNull();
    const toReview = await db.su.query<{ id: string; actor_type: string }>(
      `SELECT id, actor_type FROM task_transitions WHERE task_id = $1 AND to_state = 'in_review'`,
      [ids.review],
    );
    expect(review.entered!.transitionId).toBe(toReview.rows[0]!.id);
    expect(review.entered!.actorType).toBe(toReview.rows[0]!.actor_type);
    expect(review.project).toEqual({ id: p.commerceProject, name: 'Commerce' });
    expect(review.reviewerUserId).toBe(ids.alice);

    // The recorded start, at its exact place in the run timeline.
    const started = review.latestRun!.started!;
    expect(started).not.toBeNull();
    const at = await pageAt(ids.reviewRun, started.place.pageAfter);
    const ev = at.items.find((e) => e.seq === started.place.seq);
    expect(ev?.type).toBe('RUN_STARTED');
    expect(at.position + at.items.indexOf(ev!) + 1).toBe(started.place.position);

    // Failed, with its budget outcome; queued, with no start claimed.
    expect(by.get(ids.failed)!.latestRun).toMatchObject({
      id: ids.failedRun,
      state: 'failed',
      outcome: 'budget_exhausted',
    });
    const queued = by.get(ids.queued)!;
    expect(queued.latestRun).toMatchObject({
      id: ids.queuedRun,
      state: 'queued',
      outcome: null,
      started: null,
      endedAt: null,
    });
    // Proposed and never moved: no transition is claimed, and no run.
    expect(by.get(ids.proposed)).toMatchObject({ entered: null, latestRun: null });
  });

  it('shows a person’s acceptance in the finished view, attributed to its transition', async () => {
    const page = await work({ view: 'finished' });
    expect(page.items.map((i) => i.task.id)).toEqual([ids.accepted]);
    const accepted = await db.su.query<{ id: string }>(
      `SELECT id FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
      [ids.accepted],
    );
    expect(page.items[0]!.entered).toMatchObject({
      transitionId: accepted.rows[0]!.id,
      actorType: 'human',
      actorId: ids.alice,
    });
    expect(page.items[0]!.latestRun).toMatchObject({
      id: ids.acceptedRun,
      outcome: 'completed_unverified',
    });
    expect(page.counts).toEqual([
      { state: 'accepted', count: 1 },
      { state: 'cancelled', count: 0 },
    ]);
  });

  it('narrows by state and project before paging, and pages ties without gaps', async () => {
    expect((await work({ state: 'in_review' })).items.map((i) => i.task.id)).toEqual([ids.review]);
    const analytics = await work({ project: p.analyticsProject });
    expect(analytics.items.map((i) => i.task.id)).toEqual([ids.failed]);
    expect(analytics.counts.find((c) => c.state === 'proposed')).toEqual({
      state: 'proposed',
      count: 0,
    });
    // Two tasks of one state updated at the same instant (superuser; immutable history untouched).
    const extra = (await task('Second proposal')).id;
    // Replica role: the versioned-row trigger would otherwise stamp a new updated_at.
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `UPDATE tasks SET updated_at = (SELECT updated_at FROM tasks WHERE id = $1) WHERE id = $2`,
        [ids.proposed, extra],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const all = await work();
    for (const limit of [1, 2, 3]) {
      const walked = await walkWork({}, limit);
      expect(walked.map((i) => i.task.id)).toEqual(all.items.map((i) => i.task.id));
    }
    const tied = all.items.filter((i) => [ids.proposed, extra].includes(i.task.id));
    expect(tied.map((i) => i.task.id)).toEqual([ids.proposed, extra].sort());
  });

  it('binds its cursor to the caller, company, view, state and project', async () => {
    const first = await work({ limit: '1' });
    const cursor = first.nextCursor!;
    expect(cursor).toBeTruthy();
    const refused = async (q: Record<string, string>, who = alice, company = p.company) => {
      const r = await who.get(workUrl({ limit: '1', cursor, ...q }, company), h).expect(400);
      expect(r.body.code).toBe('invalid_cursor');
    };
    await refused({ view: 'finished' });
    await refused({ state: 'failed' });
    await refused({ project: p.commerceProject });
    await refused({}, carol);
    await refused({}, alice, ids.otherCompany);
    await refused({ cursor: `${cursor}x` });
    // The auditor reads the same inbox with a cursor of their own.
    const audited = await work({}, carol);
    expect(audited.items.map((i) => i.task.id)).toEqual((await work()).items.map((i) => i.task.id));
  });

  it('validates its query like the contract', async () => {
    for (const q of [
      { view: 'created' },
      { state: 'accepted' },
      { view: 'finished', state: 'running' },
      { project: 'nope' },
      { limit: '0' },
      { limit: '101' },
      { since: since },
    ]) {
      const r = await alice.get(workUrl(q), h).expect(400);
      expect(r.body.code).toBe('validation_failed');
    }
    // Another company's project named under this company is not found.
    await alice.get(workUrl({ project: ids.otherProject }), h).expect(404);
    await alice.get(workUrl({}, randomUUID()), h).expect(404);
  });
});

describe('changes: run starts and exact event places', () => {
  it('projects RUN_STARTED with its source, actor and exact place', async () => {
    const all = await walkChanges({}, 100);
    for (const runId of [ids.reviewRun, ids.acceptedRun, ids.failedRun]) {
      const entries = runEntries(all, runId);
      expect(entries.map((i) => i.kind)).toEqual(['run_queued', 'run_started', 'run_outcome']);
      const startedEntry = entries[1]!;
      expect(startedEntry).toMatchObject({
        source: { type: 'run_event' },
        actorType: 'agent',
        actorId: ids.agent,
        subject: { type: 'agent_run', id: runId },
        detail: { kind: 'run_started', runId, agentName: 'Ada' },
      });
      const stored = await db.su.query<{ id: string; seq: number }>(
        `SELECT id, seq FROM run_events WHERE run_id = $1 AND type = 'RUN_STARTED'`,
        [runId],
      );
      expect(startedEntry.source.id).toBe(stored.rows[0]!.id);
      for (const e of entries) {
        const place = placeOf(e.detail)!;
        expect(place.pageAfter).toBe(-1);
        const page = await pageAt(runId, place.pageAfter);
        const ev = page.items.find((x) => x.seq === place.seq)!;
        expect(ev).toBeDefined();
        expect(place.seq).toBe(await seqOf(e.source.id));
        expect(page.position + page.items.indexOf(ev) + 1).toBe(place.position);
      }
    }
    // A run nobody picked up has a queued entry and no started entry.
    expect(runEntries(all, ids.queuedRun).map((i) => i.kind)).toEqual(['run_queued']);
  });

  it('pages equal-instant run events once each, and a new session sees later events', async () => {
    const a = runEntries(await walkChanges({}, 100), ids.reviewRun)[1]!;
    const b = runEntries(await walkChanges({}, 100), ids.acceptedRun)[1]!;
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(
        `UPDATE run_events SET created_at = (SELECT created_at FROM run_events WHERE id = $1) WHERE id = $2`,
        [a.source.id, b.source.id],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const full = await walkChanges({}, 100);
    for (const limit of [1, 2, 5])
      expect((await walkChanges({}, limit)).map(key)).toEqual(full.map(key));
    expect(new Set(full.map(key)).size).toBe(full.length);
    const tied = full.filter((i) => [a.source.id, b.source.id].includes(i.source.id));
    expect(tied.map((i) => i.source.id)).toEqual([a.source.id, b.source.id].sort());

    // A run started between pages stays out of the session it arrived in.
    const first = await changes({ limit: '2' });
    const extra = (await task('Late arrival')).id;
    await move(extra, 'ready');
    const lateRun = (await runTo(extra, 'succeeded')).id;
    const rest: Change[] = [];
    let cursor = first.nextCursor;
    while (cursor) {
      const page = await changes({ limit: '2', cursor });
      rest.push(...page.items);
      cursor = page.nextCursor;
    }
    expect(runEntries([...first.items, ...rest], lateRun)).toEqual([]);
    expect(runEntries(await walkChanges({}, 100), lateRun).map((i) => i.kind)).toEqual([
      'run_queued',
      'run_started',
      'run_outcome',
    ]);
  });

  it('links an event beyond the first timeline page to the page that holds it', async () => {
    // Lengthen the failed run's timeline: its terminal event moves after 600 copies of the run's
    // own MODEL_REQUESTED event (superuser; replica role so immutable rows can be rearranged).
    const terminal = (
      await db.su.query<{ seq: number }>(
        `SELECT seq FROM run_events WHERE run_id = $1 AND type IN ('RUN_FAILED','BUDGET_EXHAUSTED')
          ORDER BY seq DESC LIMIT 1`,
        [ids.failedRun],
      )
    ).rows[0]!.seq;
    const earlier = Number(
      (
        await db.su.query<{ n: string }>(
          `SELECT count(*) AS n FROM run_events WHERE run_id = $1 AND seq < $2`,
          [ids.failedRun, terminal],
        )
      ).rows[0]!.n,
    );
    await db.su.query(`SET session_replication_role = replica`);
    try {
      await db.su.query(`UPDATE run_events SET seq = seq + 10000 WHERE run_id = $1 AND seq >= $2`, [
        ids.failedRun,
        terminal,
      ]);
      await db.su.query(
        `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, schema_version, payload, created_at)
         SELECT m.tenant_id, m.company_id, m.run_id, $2 + g, m.type, m.schema_version, m.payload, m.created_at
           FROM (SELECT * FROM run_events WHERE run_id = $1 AND type = 'MODEL_REQUESTED' ORDER BY seq LIMIT 1) m
          CROSS JOIN generate_series(0, 599) g`,
        [ids.failedRun, terminal],
      );
    } finally {
      await db.su.query(`SET session_replication_role = DEFAULT`);
    }
    const outcome = runEntries(await walkChanges({}, 100), ids.failedRun).find(
      (i) => i.kind === 'run_outcome',
    )!;
    const place = placeOf(outcome.detail)!;
    expect(place.seq).toBe(terminal + 10000);
    expect(place.position).toBe(earlier + 600 + 1);
    expect(place.pageAfter).toBeGreaterThanOrEqual(0);
    const page = await pageAt(ids.failedRun, place.pageAfter);
    const ev = page.items.find((e) => e.seq === place.seq);
    expect(ev).toBeDefined();
    expect(await seqOf(outcome.source.id)).toBe(place.seq);
    expect(page.position + page.items.indexOf(ev!) + 1).toBe(place.position);
    // The first page does not hold it.
    expect((await pageAt(ids.failedRun, -1)).items.some((e) => e.seq === place.seq)).toBe(false);
  });

  it('keeps review tokens working for pages that include run starts', async () => {
    const page = await changes({ limit: '100' });
    expect(page.items.some((i) => i.kind === 'run_started')).toBe(true);
    const marked = ChangeReviewResult.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/changes/reviews`, { token: page.reviewToken, since }, h)
          .expect(200)
      ).body,
    );
    expect(marked.marked + marked.alreadyReviewed).toBe(page.items.length);
    const left = await changes({ limit: '100', view: 'unreviewed' });
    const before = new Set(page.items.map(key));
    expect(left.items.filter((i) => before.has(key(i)))).toEqual([]);
  });
});
