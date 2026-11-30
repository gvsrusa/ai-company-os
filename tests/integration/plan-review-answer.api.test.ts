import { createDecipheriv, createECDH, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { pino } from 'pino';
import type { Kysely } from 'kysely';
import {
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanReview,
  Project,
  PushDeliveryAction,
  PushDeliveryPage,
  PushPayload,
  PushSubscription,
  WorkQueuePage,
  queueLinkPath,
} from '@aicos/contracts';
import { createDb, type DB } from '@aicos/database';
import { createOutboxRelay } from '../../apps/worker/src/relay.js';
import { PushSender } from '../../apps/api/src/notifications/push.sender.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { compareApiRead, startNative, stopNative } from '../support/native-api.js';
import { createTenant, startApi, type ApiClient, type TestApi } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0153: (1) "Answer and return": the teammate a plan was handed to with a question answers
 * it; one immutable answer bound to that assignment and the reviewed draft version is committed
 * with the handoff that returns the plan, under the draft lock, and stays readable after later
 * handoffs. (2) "Open current action": one recorded push delivery resolves, on demand, to the
 * queue's destination while it still stands for work its reader can do, and to "ended" once the
 * work was handled, reassigned or superseded. Real Keycloak users, PostgreSQL with RLS, Temporal
 * and the planning worker (scripted model), the outbox relay and the API's push sender against a
 * local push-service stand-in.
 */
let db: TestDatabase;
let api: TestApi;
let native: Awaited<ReturnType<typeof startNative>>;
let worker: TestWorker;
let relayDb: Kysely<DB>;
let alice: ApiClient; // owner
let carol: ApiClient; // admin
let dave: ApiClient; // member, drafts the plans
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
let planner: string;
const ids: Record<string, string> = {};
const subs: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
const model = new ScriptedModel(() => ({ content: PLAN, promptTokens: 40, completionTokens: 60 }));
const taskQueue = `test-plan-answer-${randomUUID()}`;
const push = {
  server: null as Server | null,
  base: '',
  seen: [] as { path: string; body: Buffer }[],
};

function browser() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    decrypt(body: Buffer): unknown {
      const salt = body.subarray(0, 16);
      const idlen = body[20]!;
      const asPublic = body.subarray(21, 21 + idlen);
      const ct = body.subarray(21 + idlen);
      const hmac = (k: Buffer, d: Buffer) => createHmac('sha256', k).update(d).digest();
      const expand = (prk: Buffer, info: string | Buffer, n: number) =>
        hmac(prk, Buffer.concat([Buffer.from(info), Buffer.from([1])])).subarray(0, n);
      const ikm = expand(
        hmac(auth, ecdh.computeSecret(asPublic)),
        Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]),
        32,
      );
      const prk = hmac(salt, ikm);
      const d = createDecipheriv(
        'aes-128-gcm',
        expand(prk, 'Content-Encoding: aes128gcm\0', 16),
        expand(prk, 'Content-Encoding: nonce\0', 12),
      );
      d.setAuthTag(ct.subarray(ct.length - 16));
      const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
      return JSON.parse(plain.subarray(0, plain.length - 1).toString('utf8'));
    },
  };
}
type Browser = ReturnType<typeof browser>;
const browsers: Record<string, Browser> = { dave: browser(), carol: browser(), alice: browser() };

const relay = () =>
  createOutboxRelay({ db: relayDb, log: pino({ level: 'silent' }), loopbackTargets: true });
async function drain() {
  const r = relay();
  for (let i = 0; i < 50; i += 1) if ((await r.runOnce()).claimed === 0) return;
  throw new Error('relay did not drain');
}
const sender = () => api.app.get(PushSender);
async function settle() {
  await drain();
  await sender().runOnce();
}
async function subscribe(who: ApiClient, b: Browser, name: string) {
  const r = await who
    .post(
      '/v1/me/push-subscriptions',
      { endpoint: `https://push.example.test/${name}`, keys: b.keys, kinds: ['plan_ready'] },
      h,
    )
    .expect(201);
  const sub = PushSubscription.parse(r.body);
  await db.su.query(`SET session_replication_role = replica`);
  await db.su.query(`UPDATE push_subscriptions SET endpoint = $2 WHERE id = $1`, [
    sub.id,
    `${push.base}/${name}`,
  ]);
  await db.su.query(`SET session_replication_role = DEFAULT`);
  return sub.id;
}
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const getDraft = async (id: string) =>
  PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
const review = async (id: string, c: ApiClient) =>
  PlanReview.parse(
    await compareApiRead(c.at(native.publicUrl), c, `/v1/plan-drafts/${id}/review`, h),
  );
const handOff = (c: ApiClient, id: string, v: number, to: string, rev: number, note?: string) =>
  c
    .at(native.publicUrl)
    .post(
      `/v1/plan-drafts/${id}/review-handoffs`,
      { assigneeId: to, expectedRevision: rev, ...(note === undefined ? {} : { note }) },
      ifm(v),
    );
const answer = (
  c: ApiClient,
  id: string,
  v: number,
  body: { assignmentId: string; expectedRevision: number; answer: string; assigneeId?: string },
) => c.at(native.publicUrl).post(`/v1/plan-drafts/${id}/review-answers`, body, ifm(v));
const counts = async (draftId: string) =>
  (
    await db.su.query<{ answers: number; assignments: number }>(
      `SELECT (SELECT count(*) FROM plan_review_answers WHERE draft_id = $1)::int AS answers,
              (SELECT count(*) FROM plan_review_assignments WHERE draft_id = $1)::int AS assignments`,
      [draftId],
    )
  ).rows[0]!;
const queue = async (c: ApiClient) => {
  const r = await c
    .at(native.publicUrl)
    .get(`/v1/tenants/${tenant}/work-queue?kind=plan_ready&limit=100`);
  if (r.status === 403 || r.status === 404) return [];
  expect(r.status).toBe(200);
  return WorkQueuePage.parse(r.body).items;
};
const holders = async (draftId: string) => {
  const out: string[] = [];
  for (const [n, c] of [
    ['alice', alice],
    ['carol', carol],
    ['dave', dave],
  ] as const)
    if ((await queue(c)).some((i) => i.record.id === draftId)) out.push(n);
  return out;
};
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
/** A ready plan Dave handed to Carol with a question; returns its id, version and assignment. */
async function asked(question: string) {
  const id = await delegate();
  const d = await getDraft(id);
  const r = PlanReview.parse(
    (await handOff(dave, id, d.version, ids.carol!, 0, question).expect(200)).body,
  );
  return { id, version: d.version, assignmentId: r.assignment!.id };
}
async function suspend(userId: string) {
  const m = (await alice.get(`/v1/tenants/${tenant}/members/${userId}/suspension`).expect(200)).body
    .member as { version: number };
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/suspension`,
      { reason: 'Away this week' },
      { 'If-Match': `"${m.version}"` },
    )
    .expect(200);
}
async function reinstate(userId: string) {
  const v = (await alice.get(`/v1/tenants/${tenant}/members/${userId}/reinstatement`).expect(200))
    .body.member.version as number;
  await alice
    .post(
      `/v1/tenants/${tenant}/members/${userId}/reinstatement`,
      { reason: 'Back' },
      { 'If-Match': `"${v}"` },
    )
    .expect(200);
}

beforeAll(async () => {
  push.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      push.seen.push({ path: req.url!, body: Buffer.concat(chunks) });
      // Carol's browser is refused by its push service: her deliveries fail.
      res.writeHead(req.url === '/carol' ? 400 : 201);
      res.end();
    });
  });
  await new Promise<void>((r) => push.server!.listen(0, '127.0.0.1', r));
  push.base = `http://127.0.0.1:${(push.server.address() as AddressInfo).port}`;
  const vapid = createECDH('prime256v1');
  vapid.generateKeys();
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startApi(db, {
    taskQueue,
    env: {
      VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'),
      VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
      VAPID_SUBJECT: 'mailto:ops@example.test',
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: 'true',
    },
  });
  worker = await startTestWorker(db, taskQueue, (route) => {
    if (route !== SCRIPTED) throw new Error(`no model for ${route}`);
    return model;
  });
  relayDb = createDb(db.runtimeUrl, { max: 2 });
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'plan-answer-tenant');
  bobTenant = await createTenant(bob, 'plan-answer-other');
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
    ['bob', bob],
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
  await drain();
  for (const [n, c] of [
    ['dave', dave],
    ['carol', carol],
    ['alice', alice],
  ] as const)
    subs[n] = await subscribe(c, browsers[n]!, n);
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await worker?.stop();
  await relayDb?.destroy();
  await api?.close();
  await db?.drop();
  push.server?.close();
});

describe('Answer and return (ADR-0153)', () => {
  const Q1 = 'Should <b>api</b> really wait for the schema? Check criterion 2.';
  const A1 = 'Yes: the orders API reads the new columns. Kept the dependency.';
  const Q2 = 'Ready to apply after the answer?';

  it('answers the question, returns the plan, and keeps the exchange after another handoff', async () => {
    const q = await asked(Q1);
    ids.answered = q.id;
    const mine = await review(q.id, carol);
    expect(mine.answerReturn).toEqual({
      returnTo: { userId: ids.dave, displayName: expect.any(String) },
      returnToEligible: true,
    });
    expect(mine.exchanges).toMatchObject([
      { assignmentId: q.assignmentId, revision: 1, question: Q1, answer: null },
    ]);
    // Only the holder answers; the asker and an owner see the question but cannot answer it.
    expect((await review(q.id, dave)).answerReturn).toBeNull();
    expect((await review(q.id, alice)).answerReturn).toBeNull();

    const body = { assignmentId: q.assignmentId, expectedRevision: 1, answer: A1 };
    const before = await counts(q.id);
    expect((await answer(alice, q.id, q.version, body).expect(403)).body.code).toBe('forbidden');
    expect((await answer(dave, q.id, q.version, body).expect(403)).body.code).toBe('forbidden');
    // Another tenant cannot see the draft at all.
    await bob
      .post(`/v1/plan-drafts/${q.id}/review-answers`, body, {
        'X-Tenant-Id': bobTenant,
        'If-Match': `"${q.version}"`,
      })
      .expect(404);
    // Stale version or revision, another assignment, a recipient other than the asker.
    expect((await answer(carol, q.id, q.version - 1, body).expect(412)).body.code).toBe(
      'precondition_failed',
    );
    expect(
      (await answer(carol, q.id, q.version, { ...body, expectedRevision: 2 }).expect(412)).body
        .code,
    ).toBe('precondition_failed');
    await answer(carol, q.id, q.version, { ...body, assignmentId: randomUUID() }).expect(412);
    expect(
      (await answer(carol, q.id, q.version, { ...body, assigneeId: ids.alice }).expect(409)).body
        .code,
    ).toBe('plan_reviewer_ineligible');
    await carol.post(`/v1/plan-drafts/${q.id}/review-answers`, body, h).expect(428);
    await answer(carol, q.id, q.version, { ...body, answer: '   ' }).expect(400);
    await answer(carol, q.id, q.version, { ...body, extra: 1 } as typeof body).expect(400);
    expect(await counts(q.id)).toEqual(before);

    const r = PlanReview.parse((await answer(carol, q.id, q.version, body).expect(200)).body);
    expect(r).toMatchObject({
      routing: 'assignee',
      revision: 2,
      recipient: { userId: ids.dave },
      assignment: {
        revision: 2,
        assignee: { userId: ids.dave },
        previous: { userId: ids.carol },
        assignedBy: { userId: ids.carol },
        note: null,
      },
      answerReturn: null,
    });
    expect(r.exchanges).toMatchObject([
      {
        question: Q1,
        askedBy: { userId: ids.dave },
        askedOf: { userId: ids.carol },
        askedAtVersion: q.version,
        answer: {
          text: A1,
          answeredBy: { userId: ids.carol },
          reviewedVersion: q.version,
          returnedTo: { userId: ids.dave },
        },
      },
    ]);
    expect(await counts(q.id)).toEqual({ answers: 1, assignments: 2 });
    expect(await holders(q.id)).toEqual(['dave']);

    // Dave is alerted that the plan came back (the return is a handoff episode of its own).
    await settle();
    const back = await db.su.query(
      `SELECT 1 FROM push_deliveries d JOIN plan_review_assignments a ON d.episode LIKE '%:review:' || a.id
        WHERE d.subscription_id = $1 AND d.record_id = $2 AND a.revision = 2 AND d.status = 'sent'`,
      [subs.dave, q.id],
    );
    expect(back.rowCount).toBe(1);

    // Repeated submission: refused, nothing duplicated.
    expect((await answer(carol, q.id, q.version, body).expect(409)).body.code).toBe('conflict');
    expect(await counts(q.id)).toEqual({ answers: 1, assignments: 2 });

    // Dave hands it on with a new question; the original exchange is still there, answered.
    await handOff(dave, q.id, q.version, ids.alice!, 2, Q2).expect(200);
    const later = await review(q.id, alice);
    expect(later.answerReturn).toMatchObject({ returnTo: { userId: ids.dave } });
    expect(later.exchanges.map((x) => [x.question, x.answer?.text ?? null])).toEqual([
      [Q2, null],
      [Q1, A1],
    ]);
    // Every member reads the same history.
    expect((await review(q.id, carol)).exchanges).toEqual(later.exchanges);
  });

  it('keeps the answer out of events, audit metadata and notifications', async () => {
    await settle();
    const leak = await db.su.query<{ o: number; a: number }>(
      `SELECT (SELECT count(*) FROM outbox_events WHERE payload::text LIKE '%orders API reads%')::int AS o,
              (SELECT count(*) FROM audit_events WHERE event_metadata::text LIKE '%orders API reads%')::int AS a`,
    );
    expect(leak.rows[0]).toEqual({ o: 0, a: 0 });
    const audit = await db.su.query<{ m: Record<string, unknown> }>(
      `SELECT event_metadata AS m FROM audit_events
        WHERE action = 'plan_draft.review_answered' AND resource_id = $1`,
      [ids.answered],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.m).toMatchObject({ from: ids.carol, to: ids.dave, revision: 2 });
    // Nothing in any push carries the question or the answer.
    const pushes = push.seen
      .filter((s) => s.path !== '/carol')
      .map((s) => JSON.stringify(PushPayload.parse(browsers[s.path.slice(1)]!.decrypt(s.body))));
    expect(pushes.length).toBeGreaterThan(0);
    for (const x of pushes) expect(x).not.toMatch(/orders API reads|criterion 2/);
  });

  it('answer racing a reassignment: one wins; a lost answer leaves neither answer nor return', async () => {
    const q = await asked('Race: reassignment?');
    const [an, ho] = await Promise.all([
      answer(carol, q.id, q.version, {
        assignmentId: q.assignmentId,
        expectedRevision: 1,
        answer: 'Answer that may lose',
      }),
      handOff(alice, q.id, q.version, ids.dave!, 1),
    ]);
    expect([an.status, ho.status].sort()).toEqual([200, 412]);
    expect(await counts(q.id)).toEqual({ answers: an.status === 200 ? 1 : 0, assignments: 2 });
    const latest = await db.su.query<{ assigned_by: string }>(
      `SELECT assigned_by FROM plan_review_assignments WHERE draft_id = $1 ORDER BY revision DESC LIMIT 1`,
      [q.id],
    );
    expect(latest.rows[0]!.assigned_by).toBe(an.status === 200 ? ids.carol : ids.alice);
  });

  it('answer racing a draft edit: a lost answer leaves nothing', async () => {
    const q = await asked('Race: edit?');
    const [an, ed] = await Promise.all([
      answer(carol, q.id, q.version, {
        assignmentId: q.assignmentId,
        expectedRevision: 1,
        answer: 'Answer that may lose to an edit',
      }),
      dave.patch(
        `/v1/plan-drafts/${q.id}`,
        { tasks: [{ key: 'api', selected: false }] },
        ifm(q.version),
      ),
    ]);
    // The answer does not change the draft version, so an edit after it still applies.
    expect(ed.status).toBe(200);
    expect([200, 412]).toContain(an.status);
    expect(await counts(q.id)).toEqual(
      an.status === 200 ? { answers: 1, assignments: 2 } : { answers: 0, assignments: 1 },
    );
    if (an.status === 412) {
      // Reviewing the edited plan, the teammate answers at the new version.
      const v = (await getDraft(q.id)).version;
      const r = PlanReview.parse(
        (
          await answer(carol, q.id, v, {
            assignmentId: q.assignmentId,
            expectedRevision: 1,
            answer: 'Answered after the edit',
          }).expect(200)
        ).body,
      );
      expect(r.exchanges[0]).toMatchObject({
        askedAtVersion: q.version,
        answer: { reviewedVersion: v },
      });
    }
  });

  it('answer racing apply: an answer after apply records nothing', async () => {
    const q = await asked('Race: apply?');
    const [an, ap] = await Promise.all([
      answer(carol, q.id, q.version, {
        assignmentId: q.assignmentId,
        expectedRevision: 1,
        answer: 'Answer that may lose to apply',
      }),
      dave.post(`/v1/plan-drafts/${q.id}/apply`, {}, ifm(q.version)),
    ]);
    expect(ap.status).toBe(200);
    expect([200, 409]).toContain(an.status);
    expect(await counts(q.id)).toEqual(
      an.status === 200 ? { answers: 1, assignments: 2 } : { answers: 0, assignments: 1 },
    );
    expect((await getDraft(q.id)).status).toBe('applied');
    // Applied: nothing more can be answered.
    expect(
      (
        await answer(carol, q.id, q.version, {
          assignmentId: q.assignmentId,
          expectedRevision: 1,
          answer: 'Too late',
        })
      ).status,
    ).toBe(409);
  });

  it('the database refuses an answer that is not committed with its return', async () => {
    const q = await asked('Database guard?');
    const ins = (questionRevision: number, by: string) =>
      db.su.query(
        `INSERT INTO plan_review_answers (tenant_id, company_id, draft_id, question_revision,
           return_revision, draft_version, answer, answered_by) VALUES ($1,$2,$3,$4,$5,$6,'x',$7)`,
        [tenant, p.company, q.id, questionRevision, questionRevision + 1, q.version, by],
      );
    // No return assignment exists yet (the FK), and only the assignee may answer.
    await expect(ins(1, ids.carol!)).rejects.toThrow();
    await expect(ins(1, ids.dave!)).rejects.toThrow();
    expect(await counts(q.id)).toEqual({ answers: 0, assignments: 1 });
  });

  it('a suspended asker: the answer returns it to a chosen eligible teammate', async () => {
    const q = await asked('Who covers while I am away?');
    await suspend(ids.dave!);
    try {
      const r = await review(q.id, carol);
      expect(r.answerReturn).toEqual({
        returnTo: { userId: ids.dave, displayName: expect.any(String) },
        returnToEligible: false,
      });
      expect(r.candidates.map((c) => c.userId)).toEqual([ids.alice]);
      const body = { assignmentId: q.assignmentId, expectedRevision: 1, answer: 'Alice covers.' };
      expect((await answer(carol, q.id, q.version, body).expect(409)).body.code).toBe(
        'plan_reviewer_ineligible',
      );
      expect(
        (await answer(carol, q.id, q.version, { ...body, assigneeId: ids.dave }).expect(409)).body
          .code,
      ).toBe('plan_reviewer_ineligible');
      expect(
        (await answer(carol, q.id, q.version, { ...body, assigneeId: ids.carol }).expect(409)).body
          .code,
      ).toBe('plan_reviewer_ineligible');
      expect(await counts(q.id)).toEqual({ answers: 0, assignments: 1 });
      const done = PlanReview.parse(
        (await answer(carol, q.id, q.version, { ...body, assigneeId: ids.alice }).expect(200)).body,
      );
      expect(done).toMatchObject({ recipient: { userId: ids.alice }, routing: 'assignee' });
      expect(done.exchanges[0]!.answer).toMatchObject({
        text: 'Alice covers.',
        returnedTo: { userId: ids.alice },
      });
    } finally {
      await reinstate(ids.dave!);
    }
  });
});

describe('Open current action from delivery history (ADR-0153)', () => {
  const history = async (c: ApiClient, sub: string) =>
    PushDeliveryPage.parse(
      (await c.get(`/v1/me/push-subscriptions/${sub}/deliveries?limit=100`, h).expect(200)).body,
    ).items;
  const action = (c: ApiClient, sub: string, delivery: string, headers = h) =>
    c
      .at(native.publicUrl)
      .get(`/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`, headers);
  const resolve = async (c: ApiClient, sub: string, delivery: string) =>
    PushDeliveryAction.parse(
      await compareApiRead(
        c.at(native.publicUrl),
        c,
        `/v1/me/push-subscriptions/${sub}/deliveries/${delivery}/action`,
        h,
      ),
    );
  const deliveryOf = async (sub: string, draftId: string, like: string) =>
    (
      await db.su.query<{ id: string; status: string; reason: string | null }>(
        `SELECT id, status, reason FROM push_deliveries
          WHERE subscription_id = $1 AND record_id = $2 AND episode LIKE $3
          ORDER BY created_at DESC LIMIT 1`,
        [sub, draftId, like],
      )
    ).rows[0]!;

  it('a failed delivery for a still-open review opens the same destination as My Work; later episodes end it', async () => {
    const id = await delegate();
    await settle();
    const d = await getDraft(id);
    await handOff(dave, id, d.version, ids.carol!, 0).expect(200);
    await settle();
    // Carol's push service refused it: the history says so, and the work is still hers.
    const failed = await deliveryOf(subs.carol!, id, '%:review:%');
    expect(failed.status).toBe('failed');
    const row = (await history(carol, subs.carol!)).find((x) => x.id === failed.id)!;
    expect(row).toMatchObject({ state: 'rejected', kind: 'plan_ready', httpStatus: 400 });

    const seen = push.seen.length;
    const planned = (await db.su.query(`SELECT count(*)::int AS n FROM push_deliveries`)).rows[0];
    const open = await resolve(carol, subs.carol!, failed.id);
    const item = (await queue(carol)).find((i) => i.record.id === id)!;
    expect(open).toEqual({
      deliveryId: failed.id,
      kind: 'plan_ready',
      state: 'open',
      path: queueLinkPath(tenant, item.link, item.record.id),
    });
    expect(open.path).toContain(`?draft=${id}#plan-h`);
    // Reading history and resolving the action send nothing and keep the stored outcome.
    await settle();
    expect(push.seen.length).toBe(seen);
    expect((await db.su.query(`SELECT count(*)::int AS n FROM push_deliveries`)).rows[0]).toEqual(
      planned,
    );
    expect(await deliveryOf(subs.carol!, id, '%:review:%')).toEqual(failed);

    // Dave's generation alert was superseded by the handoff: a later episode of the same plan.
    const gen = await deliveryOf(subs.dave!, id, `plan:${id}:%`);
    expect(gen.status).toBe('sent');
    expect(await resolve(dave, subs.dave!, gen.id)).toMatchObject({ state: 'ended', path: null });

    // Reassigned: Carol's alert has ended; Alice's own alert for the new episode is open.
    await handOff(carol, id, d.version, ids.alice!, 1).expect(200);
    await settle();
    expect(await resolve(carol, subs.carol!, failed.id)).toMatchObject({
      state: 'ended',
      path: null,
    });
    const alices = await deliveryOf(subs.alice!, id, '%:review:%');
    expect((await resolve(alice, subs.alice!, alices.id)).state).toBe('open');

    // Handed back to Carol: a later episode on the same record; her earlier alert stays ended.
    await handOff(alice, id, d.version, ids.carol!, 2).expect(200);
    await settle();
    expect((await resolve(carol, subs.carol!, failed.id)).state).toBe('ended');
    const again = await deliveryOf(subs.carol!, id, '%:review:%');
    expect(again.id).not.toBe(failed.id);
    expect((await resolve(carol, subs.carol!, again.id)).state).toBe('open');
    expect((await resolve(alice, subs.alice!, alices.id)).state).toBe('ended');

    // Completed (applied): nothing is actionable any more.
    await dave.post(`/v1/plan-drafts/${id}/apply`, {}, ifm(d.version)).expect(200);
    expect((await resolve(carol, subs.carol!, again.id)).state).toBe('ended');
    ids.failedDelivery = failed.id;
  });

  it('another member, another subscription, another tenant and a revoked device are the same 404', async () => {
    const del = ids.failedDelivery!;
    const codes: string[] = [];
    for (const r of [
      await action(dave, subs.carol!, del),
      await action(alice, subs.carol!, del),
      await action(carol, subs.dave!, del),
      await action(carol, subs.carol!, randomUUID()),
      await action(bob, subs.carol!, del, { 'X-Tenant-Id': bobTenant }),
    ]) {
      expect(r.status).toBe(404);
      codes.push(r.body.code as string);
    }
    expect(new Set(codes)).toEqual(new Set(['not_found']));
    await action(carol, subs.carol!, 'not-a-uuid').expect(400);
    await carol.delete(`/v1/me/push-subscriptions/${subs.carol}`, h).expect(204);
    expect((await action(carol, subs.carol!, del).expect(404)).body.code).toBe('not_found');
  });
});
