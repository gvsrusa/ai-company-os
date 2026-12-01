import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ChangeReviewResult,
  ChangesPage,
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanReview,
  Project,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0158: company "Changes since" shows plan-review exchanges. "Review requested" is read from
 * the question's immutable assignment and "Answered and returned" from the immutable answer (its
 * paired return handoff is not a second entry). Participants and versions only, never the
 * question or answer text; edits, application and cancellation keep what was recorded. Window,
 * cursor, project filter and per-reader review marks are the feed's own. Real Keycloak users,
 * PostgreSQL with RLS, Temporal and the planning worker with a scripted model.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let carol: ApiClient; // admin, is asked
let dave: ApiClient; // member, drafts and asks
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
let start: string;
const ids: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
const model = new ScriptedModel(() => ({ content: PLAN, promptTokens: 40, completionTokens: 60 }));
const taskQueue = `test-plan-changes-${randomUUID()}`;
const Q1 = 'SECRET-QUESTION: should api wait for the schema?';
const A1 = 'SECRET-ANSWER: yes, it reads the new columns.';
const Q3 = 'SECRET-QUESTION-3: ready to apply?';

const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDraft = async (id: string) =>
  PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const handOff = (c: ApiClient, id: string, v: number, to: string, rev: number, note?: string) =>
  c.post(
    `/v1/plan-drafts/${id}/review-handoffs`,
    { assigneeId: to, expectedRevision: rev, ...(note === undefined ? {} : { note }) },
    ifm(v),
  );
const answer = (
  c: ApiClient,
  id: string,
  v: number,
  body: { assignmentId: string; expectedRevision: number; answer: string },
) => c.post(`/v1/plan-drafts/${id}/review-answers`, body, ifm(v));
async function until(what: string, check: () => Promise<boolean>, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
async function delegate(): Promise<string> {
  const r = await dave
    .post(
      `/v1/objectives/${objective.id}/plan-drafts`,
      { projectId: p.commerceProject, agentId: planner },
      h,
    )
    .expect(201);
  const id = PlanDraft.parse(r.body).id;
  await until(
    `plan ${id}`,
    async () =>
      (await db.su.query(`SELECT 1 FROM plan_drafts WHERE id = $1 AND status = 'ready'`, [id]))
        .rowCount === 1,
  );
  return id;
}
type Q = Record<string, string | string[]>;
const read = async (c: ApiClient, q: Q, status = 200) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) for (const x of [v].flat()) s.append(k, x);
  const r = await c
    .at(native.publicUrl)
    .get(`/v1/companies/${p.company}/changes?${s}`, h)
    .expect(status);
  return r;
};
/** Every plan-review entry of the window, page by page (`limit` per page). */
async function planEntries(c: ApiClient, q: Q, limit = 100) {
  const all: ReturnType<typeof ChangesPage.parse>['items'] = [];
  const bodies: string[] = [];
  let cursor: string | null = null;
  do {
    const r = await read(c, { ...q, limit: String(limit), ...(cursor ? { cursor } : {}) });
    bodies.push(JSON.stringify(r.body));
    const page = ChangesPage.parse(r.body);
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return {
    items: all.filter((i) => i.subject.type === 'plan_draft'),
    raw: bodies.join(''),
    all,
  };
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, (route) => {
    if (route !== SCRIPTED) throw new Error(`no model for ${route}`);
    return model;
  });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-changes-tenant');
  await createTenant(bob, 'plan-changes-other');
  h = { 'X-Tenant-Id': tenant };
  for (const [c, role] of [
    [carol, 'admin'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await c.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    ids[n] = (await c.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: Math.max(cur.maxCostMicros, 10_000),
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  planner = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'planner',
          name: 'Planner',
          roleTitle: 'Engineer',
          instructions: 'Plan carefully.',
          allowedTools: ['task_details'],
          modelRoutes: [SCRIPTED],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  );
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(
      `/v1/projects/${p.commerceProject}`,
      { objectiveId: objective.id },
      ifm(commerce.version),
    )
    .expect(200);
  start = new Date(Date.now() - 1000).toISOString();
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('Plan-review exchanges in company Changes since (ADR-0158)', () => {
  it('ask, answer, hand off again and apply: one entry for the question, one for its answer', async () => {
    const id = await delegate();
    ids.draft = id;
    let d = await getDraft(id);
    const asked = PlanReview.parse(
      (await handOff(dave, id, d.version, ids.carol!, 0, Q1).expect(200)).body,
    );
    ids.question = asked.assignment!.id;
    ids.askedAt = String(d.version);
    const returned = PlanReview.parse(
      (
        await answer(carol, id, d.version, {
          assignmentId: ids.question,
          expectedRevision: 1,
          answer: A1,
        }).expect(200)
      ).body,
    );
    expect(returned.revision).toBe(2);
    ids.answer = (
      await db.su.query<{ id: string }>(`SELECT id FROM plan_review_answers WHERE draft_id = $1`, [
        id,
      ])
    ).rows[0]!.id;
    // Dave edits the plan, hands it on without a question (no entry), then applies it.
    await dave
      .patch(
        `/v1/plan-drafts/${id}`,
        { tasks: [{ key: 'schema', title: 'Design the order schema (v2)' }] },
        ifm(d.version),
      )
      .expect(200);
    d = await getDraft(id);
    await handOff(dave, id, d.version, ids.alice!, 2).expect(200);
    await alice.post(`/v1/plan-drafts/${id}/apply`, {}, ifm(d.version)).expect(200);

    // One page per entry: across page boundaries each appears exactly once.
    for (const limit of [1, 100]) {
      const { items, raw } = await planEntries(alice, { since: start }, limit);
      expect(items.map((i) => [i.kind, i.source.type, i.source.id])).toEqual([
        ['plan_review_requested', 'plan_review_question', ids.question],
        ['plan_review_returned', 'plan_review_answer', ids.answer],
      ]);
      const [q, a] = items;
      expect(q).toMatchObject({
        actorType: 'human',
        actorId: ids.dave,
        project: { id: p.commerceProject },
        task: null,
        subject: { type: 'plan_draft', id, title: 'Ship order history' },
        detail: {
          kind: 'plan_review_requested',
          objective: { id: objective.id, name: 'Ship order history' },
          draftId: id,
          assignmentId: ids.question,
          askedBy: ids.dave,
          askedOf: ids.carol,
          draftVersion: Number(ids.askedAt),
        },
      });
      expect(a).toMatchObject({
        actorType: 'human',
        actorId: ids.carol,
        detail: {
          kind: 'plan_review_returned',
          draftId: id,
          assignmentId: ids.question,
          answeredBy: ids.carol,
          returnedTo: ids.dave,
          reviewedVersion: Number(ids.askedAt),
          askedAtVersion: Number(ids.askedAt),
        },
      });
      // The question and answer text stay on the draft page.
      expect(raw).not.toContain('SECRET');
    }
    // The edit and the application kept the recorded version and participants.
    expect((await getDraft(id)).version).toBeGreaterThan(Number(ids.askedAt));
  });

  it('a refused answer records no return; an edited draft keeps its question entry', async () => {
    const id = await delegate();
    const d = await getDraft(id);
    const asked = PlanReview.parse(
      (await handOff(dave, id, d.version, ids.carol!, 0, Q3).expect(200)).body,
    );
    const before = (
      await db.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM plan_review_answers`)
    ).rows[0]!.n;
    // A stale revision: the transaction records nothing (no answer, no return handoff).
    await answer(carol, id, d.version, {
      assignmentId: asked.assignment!.id,
      expectedRevision: 3,
      answer: 'SECRET-LOST',
    }).expect(412);
    // A stale draft version: nothing either.
    await answer(carol, id, d.version + 5, {
      assignmentId: asked.assignment!.id,
      expectedRevision: 1,
      answer: 'SECRET-LOST',
    }).expect(412);
    expect(
      (await db.su.query<{ n: number }>(`SELECT count(*)::int AS n FROM plan_review_answers`))
        .rows[0]!.n,
    ).toBe(before);
    // A ready plan cannot be cancelled (only one still generating); a later edit moves its
    // version while the entry keeps the version the question was asked at.
    await dave.post(`/v1/plan-drafts/${id}/cancel`, {}, ifm(d.version)).expect(409);
    await dave
      .patch(
        `/v1/plan-drafts/${id}`,
        { tasks: [{ key: 'api', title: 'Build the orders API (edited)' }] },
        ifm(d.version),
      )
      .expect(200);
    expect((await getDraft(id)).version).toBe(d.version + 1);
    const { items } = await planEntries(carol, { since: start });
    const mine = items.filter((i) => i.subject.id === id);
    expect(mine.map((i) => [i.kind, i.source.id])).toEqual([
      ['plan_review_requested', asked.assignment!.id],
    ]);
    expect(mine[0]?.detail).toMatchObject({ askedOf: ids.carol, draftVersion: d.version });
    ids.cancelled = id;
  });

  it('the window bounds are the feed’s own: exclusive start, inclusive end', async () => {
    const US = `to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
    const at = (
      await db.su.query<{ q: string; a: string }>(
        `SELECT (SELECT ${US} FROM plan_review_assignments WHERE id = $1) AS q,
                (SELECT ${US} FROM plan_review_answers WHERE id = $2) AS a`,
        [ids.question, ids.answer],
      )
    ).rows[0]!;
    // To the microsecond, as recorded.
    const qAt = at.q;
    const aAt = at.a;
    // A period ending at the question includes it; one starting there does not.
    const upToQ = await planEntries(alice, { since: start, until: qAt });
    expect(upToQ.items.map((i) => i.source.id)).toEqual([ids.question]);
    const fromQ = await planEntries(alice, { since: qAt });
    expect(fromQ.items.map((i) => i.source.id)).not.toContain(ids.question);
    expect(fromQ.items.map((i) => i.source.id)).toContain(ids.answer);
    const afterA = await planEntries(alice, { since: aAt });
    expect(afterA.items.map((i) => i.source.id)).not.toContain(ids.answer);
  });

  it('marking an entry reviewed affects only that reader', async () => {
    const r = ChangesPage.parse(
      (await read(alice, { since: start, limit: '100', project: p.commerceProject })).body,
    );
    const res = ChangeReviewResult.parse(
      (
        await alice
          .at(native.publicUrl)
          .post(
            `/v1/companies/${p.company}/changes/reviews`,
            { token: r.reviewToken, since: start, project: [p.commerceProject] },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(res.marked).toBeGreaterThan(0);
    const aliceLeft = await planEntries(alice, { since: start, view: 'unreviewed' });
    expect(aliceLeft.items).toEqual([]);
    const marked = await planEntries(alice, { since: start });
    expect(marked.items.every((i) => i.reviewedAt !== null)).toBe(true);
    const carolLeft = await planEntries(carol, { since: start, view: 'unreviewed' });
    expect(carolLeft.items.map((i) => i.source.id)).toEqual(
      expect.arrayContaining([ids.question, ids.answer]),
    );
    expect(carolLeft.items.every((i) => i.reviewedAt === null)).toBe(true);
  });

  it('another project’s filter shows none; another tenant cannot read the company', async () => {
    const other = await planEntries(alice, { since: start, project: p.analyticsProject });
    expect(other.items).toEqual([]);
    const own = await planEntries(dave, { since: start, project: p.commerceProject });
    expect(own.items.map((i) => i.source.id)).toEqual(
      expect.arrayContaining([ids.question, ids.answer]),
    );
    // Bob is no member of this tenant: refused whichever tenant header he sends.
    const since = encodeURIComponent(start);
    const r = await bob
      .at(native.publicUrl)
      .get(`/v1/companies/${p.company}/changes?since=${since}`, h);
    expect([403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain(ids.question);
  });
});
