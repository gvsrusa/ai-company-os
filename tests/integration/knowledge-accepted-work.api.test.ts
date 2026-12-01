import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, KnowledgeAcceptedWork, KnowledgeItem } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import {
  compareApiRead,
  startNative,
  stopNative,
  startRustApi,
  type RustTestApi,
} from '../support/native-api.js';
import { client, createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0173: "Accepted work to revisit" on a corrected knowledge version. Receipts are arranged
 * as the worker commits them (a knowledge_search success event with the receipts marker and one
 * receipt per returned version, ADR-0160); every acceptance and correction goes through the
 * public API, read back as real Keycloak users under RLS:
 *
 * - the task whose reviewed run received the version, accepted before the correction: one row
 *   however often it was received;
 * - another attempt of the same task, an acceptance with no selected run, a correction before
 *   the acceptance and a run whose search predates receipts: never a row;
 * - an invalidation, paged; a restricted successor hides row and count from a member and an
 *   auditor; reading changes no acceptance; another tenant: 404.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: RustTestApi;
let su: pg.Client;
let alice: ApiClient; // owner
let dave: ApiClient; // member, the reviewer
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let tenant: string;
let agentId: string;
let userId: string;

type Item = ReturnType<typeof KnowledgeItem.parse>;
const create = async (body: Record<string, unknown>): Promise<Item> =>
  KnowledgeItem.parse(
    (await dave.post(`/v1/companies/${p.company}/knowledge`, body, h).expect(201)).body,
  );
const get = async (id: string): Promise<Item> =>
  KnowledgeItem.parse((await alice.get(`/v1/knowledge/${id}`, h).expect(200)).body);
const supersede = async (id: string, patch: Record<string, unknown>) => {
  const cur = await get(id);
  return KnowledgeItem.parse(
    (
      await alice
        .patch(`/v1/knowledge/${id}`, patch, { ...h, 'If-Match': `"${cur.version}"` })
        .expect(200)
    ).body,
  );
};
const invalidate = async (id: string, reason: string) => {
  const cur = await get(id);
  await alice
    .post(`/v1/knowledge/${id}/invalidate`, { reason }, { ...h, 'If-Match': `"${cur.version}"` })
    .expect(200);
};
const revisit = async (id: string, who: ApiClient = alice, query = '') =>
  KnowledgeAcceptedWork.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/knowledge/${id}/accepted-work${query}`, h),
  );

async function task(title: string) {
  const t = await alice
    .post(`/v1/projects/${p.analyticsProject}/tasks`, { title, acceptanceCriteria: ['Done'] }, h)
    .expect(201);
  return t.body.id as string;
}
/** A finished run of `taskId` as the worker records it. */
async function storedRun(taskId: string) {
  const { rows } = await su.query<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, created_at, started_at, ended_at)
     SELECT t.tenant_id, t.company_id, t.project_id, t.id, $2, 1, $3, 'test', 'scripted', 'x', $4,
            '{"maxSteps":3,"maxToolCalls":10,"maxTotalTokens":1000,"maxDurationSeconds":60}', '{knowledge_search}',
            $5, 'succeeded', 'completed_unverified', now() - interval '3 minutes', now() - interval '2 minutes', now()
       FROM tasks t WHERE t.id = $1
     RETURNING id`,
    [taskId, agentId, `sha256:${'a'.repeat(64)}`, `wf-${randomUUID()}`, userId],
  );
  const runId = rows[0]?.id ?? '';
  await event(runId, 0, 'RUN_QUEUED', {});
  return runId;
}
const event = (runId: string, seq: number, type: string, payload: unknown) =>
  su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
  );
/** A committed knowledge_search call at `seq` that returned `versions` in order. */
async function search(runId: string, seq: number, versions: string[]) {
  await event(runId, seq, 'TOOL_SUCCEEDED', {
    tool: 'knowledge_search',
    resultPreview: '{}',
    knowledgeReceipts: { truncated: false },
  });
  for (const [i, v] of versions.entries())
    await su.query(
      `INSERT INTO knowledge_receipts (tenant_id, company_id, run_id, event_seq, position, knowledge_item_id, item_status, age_days, expired, received_at)
       VALUES ($1,$2,$3,$4,$5,$6,'current',0,false,now() - interval '1 minute')`,
      [tenant, p.company, runId, seq, i + 1, v],
    );
}
/** The task put in review, then accepted by Dave naming `reviewedRunId` (or no run). */
async function accept(
  taskId: string,
  reviewedRunId: string | null,
  extra: Record<string, unknown> = {},
) {
  // As the work arranges it: proposed → ready → running → in_review (the state guard's steps).
  for (const state of ['ready', 'running', 'in_review'])
    await su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, state]);
  // The task's version only (the full detail is another stream's evolving contract).
  const d = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as {
    task: { version: number };
  };
  await dave
    .post(
      `/v1/tasks/${taskId}/transitions`,
      {
        to: 'accepted',
        reason: 'Totals match the ledger',
        ...(reviewedRunId ? { reviewedRunId } : {}),
        ...extra,
      },
      { ...h, 'If-Match': `"${d.task.version}"` },
    )
    .expect(200);
}
const acceptances = async () =>
  (
    await su.query(
      `SELECT * FROM task_acceptance_receipts WHERE tenant_id = $1 ORDER BY transition_id`,
      [tenant],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `knowledge-accepted-work-${randomUUID()}` });
  su = new pg.Client({ connectionString: db.superUrl });
  await su.connect();
  alice = await api.as('alice@alpha.test');
  migrated.set(alice, client(native.publicUrl, 'alice@alpha.test'));
  dave = await api.as('dave@alpha.test');
  migrated.set(dave, client(native.publicUrl, 'dave@alpha.test'));
  carol = await api.as('carol@alpha.test');
  migrated.set(carol, client(native.publicUrl, 'carol@alpha.test'));
  bob = await api.as('bob@beta.test');
  migrated.set(bob, client(native.publicUrl, 'bob@beta.test'));
  tenant = await createTenant(alice, 'knowledge-accepted-work');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'knowledge-accepted-work-other') };
  userId = (await alice.get('/v1/me').expect(200)).body.id as string;
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'researcher',
          name: 'Rae',
          roleTitle: 'Researcher',
          instructions: 'Check company knowledge first.',
          allowedTools: [],
          modelRoute: 'test:scripted',
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);
afterAll(async () => {
  await su?.end();
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('accepted work to revisit (ADR-0173)', () => {
  let rate: Item;
  let taskA: string;
  let reviewedA: string;

  it('shows exactly the acceptance whose reviewed run received the corrected version', async () => {
    rate = await create({ kind: 'decision', title: 'VAT rate is 19%', body: 'Use 19%.' });
    // A: the reviewed run received it twice; another attempt received it too.
    taskA = await task('Invoice totals');
    reviewedA = await storedRun(taskA);
    await search(reviewedA, 3, [rate.id]);
    await search(reviewedA, 6, [rate.id]);
    const otherAttempt = await storedRun(taskA);
    await search(otherAttempt, 2, [rate.id]);
    await accept(taskA, reviewedA);
    // D: only a different attempt of the task received it.
    const taskD = await task('Credit notes');
    const dReceived = await storedRun(taskD);
    await search(dReceived, 2, [rate.id]);
    const dReviewed = await storedRun(taskD);
    await accept(taskD, dReviewed);
    // B: accepted with no selected run, though its only run received it.
    const taskB = await task('Refund export');
    await search(await storedRun(taskB), 2, [rate.id]);
    await accept(taskB, null);
    // L: a reviewed run whose search predates receipts.
    const taskL = await task('Legacy ledger');
    const legacy = await storedRun(taskL);
    await event(legacy, 4, 'TOOL_SUCCEEDED', { tool: 'knowledge_search', resultPreview: '{}' });
    await accept(taskL, legacy);
    // E: received, but accepted only after the correction.
    const taskE = await task('Late acceptance');
    const reviewedE = await storedRun(taskE);
    await search(reviewedE, 2, [rate.id]);

    // While current there is nothing to revisit.
    expect(await revisit(rate.id)).toMatchObject({
      status: 'current',
      correction: null,
      total: 0,
      items: [],
      next: null,
    });

    const next = await supersede(rate.id, { title: 'VAT rate is 20%', body: 'Use 20%.' });
    // ADR-0190: accepting after a visible correction names what was shown (an omission refuses).
    const shown = (await dave.get(`/v1/agent-runs/${reviewedE}/knowledge-changes`, h).expect(200))
      .body as { correctionKeys: string[] };
    await accept(taskE, reviewedE, {
      reviewedKnowledge: { basis: 'run', runId: reviewedE, correctionKeys: shown.correctionKeys },
    });

    const before = await acceptances();
    const r = await revisit(rate.id);
    expect(r.status).toBe('superseded');
    expect(r.correction).toMatchObject({
      kind: 'superseded',
      successor: { id: next.id, title: 'VAT rate is 20%' },
      current: { id: next.id },
    });
    expect(r.total).toBe(1);
    expect(r.items).toHaveLength(1);
    const [row] = r.items;
    const receipt = before.find((a) => a.task_id === taskA);
    expect(row).toMatchObject({
      relationship: 'received_by_reviewed_run',
      acceptance: { transitionId: receipt?.transition_id, taskTitle: 'Invoice totals' },
      task: { id: taskA, title: 'Invoice totals', state: 'accepted' },
      run: { id: reviewedA, agentName: 'Rae', state: 'succeeded' },
      // Repeated receipts: one row, both counted.
      receipts: 2,
      // The latest call that returned it: event 3 of the run (seq 6).
      lastRetrieval: { eventSeq: 6, place: { seq: 6, position: 3, pageAfter: -1 } },
    });
    expect(Date.parse(row?.acceptance.acceptedAt ?? '')).toBeLessThan(
      Date.parse(r.correction?.at ?? ''),
    );
    // The auditor and the member read the same rows.
    for (const who of [carol, dave])
      expect((await revisit(rate.id, who)).items.map((i) => i.task.id)).toEqual([taskA]);
    // Reading changes no acceptance.
    expect(await acceptances()).toEqual(before);
  });

  it('a later correction of the successor keeps the received version and shows the head', async () => {
    const successor = (await get(rate.id)).supersededBy ?? '';
    const head = await supersede(successor, { body: 'Use 20% from January.' });
    const r = await revisit(rate.id);
    expect(r.correction).toMatchObject({
      kind: 'superseded',
      successor: { id: successor, status: 'superseded' },
      current: { id: head.id, status: 'current' },
    });
    expect(r.items.map((i) => i.task.id)).toEqual([taskA]);
    // The successor itself was received by nobody.
    expect((await revisit(successor)).total).toBe(0);
  });

  it('an invalidation, latest acceptance first, paged', async () => {
    const policy = await create({ kind: 'summary', title: 'Refund window', body: '30 days.' });
    const tasks: string[] = [];
    for (const title of ['Refund policy page', 'Refund emails']) {
      const t = await task(title);
      const run = await storedRun(t);
      await search(run, 2, [policy.id]);
      await accept(t, run);
      tasks.push(t);
    }
    await invalidate(policy.id, 'The refund window was never 30 days.');
    const all = await revisit(policy.id);
    expect(all.correction).toMatchObject({
      kind: 'invalidated',
      reason: 'The refund window was never 30 days.',
    });
    expect(all.total).toBe(2);
    expect(all.items.map((i) => i.task.id)).toEqual([...tasks].reverse());
    const first = await revisit(policy.id, alice, '?limit=1');
    expect(first.total).toBe(2);
    expect(first.next).not.toBeNull();
    const second = await revisit(
      policy.id,
      alice,
      `?limit=1&cursor=${encodeURIComponent(first.next ?? '')}`,
    );
    expect([...first.items, ...second.items].map((i) => i.task.id)).toEqual(
      all.items.map((i) => i.task.id),
    );
    expect(second.next).toBeNull();
    await migrated
      .get(alice)!
      .get(`/v1/knowledge/${policy.id}/accepted-work?cursor=nope`, h)
      .expect(400);
    await migrated
      .get(alice)!
      .get(`/v1/knowledge/${policy.id}/accepted-work?limit=51`, h)
      .expect(400);
    await migrated
      .get(alice)!
      .get(`/v1/knowledge/${policy.id}/accepted-work?extra=1`, h)
      .expect(400);
  });

  it('a restricted successor hides the row and its count from a member and an auditor', async () => {
    const terms = await create({ kind: 'summary', title: 'Supplier terms', body: 'Net 30.' });
    const t = await task('Supplier invoices');
    const run = await storedRun(t);
    await search(run, 2, [terms.id]);
    await accept(t, run);
    await supersede(terms.id, { classification: 'restricted', body: 'Net 45.' });
    const owner = await revisit(terms.id);
    expect(owner.total).toBe(1);
    expect(owner.items.map((i) => i.task.id)).toEqual([t]);
    for (const who of [dave, carol]) {
      const r = await revisit(terms.id, who);
      expect(r).toMatchObject({ total: 0, items: [], correction: null, next: null });
      expect(JSON.stringify(r)).not.toContain(t);
      expect(JSON.stringify(r)).not.toContain(
        owner.correction?.kind === 'superseded' ? owner.correction.successor.id : 'x',
      );
    }
  });

  it('another tenant, a non-member and an unknown id find nothing', async () => {
    await migrated.get(bob)!.get(`/v1/knowledge/${rate.id}/accepted-work`, bh).expect(404);
    const r = await migrated.get(bob)!.get(`/v1/knowledge/${rate.id}/accepted-work`, h);
    expect([403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain(taskA);
    await migrated.get(alice)!.get(`/v1/knowledge/${randomUUID()}/accepted-work`, h).expect(404);
    await migrated.get(alice)!.get(`/v1/knowledge/not-a-uuid/accepted-work`, h).expect(400);
  });
});
