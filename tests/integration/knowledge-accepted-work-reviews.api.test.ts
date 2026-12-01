import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  KnowledgeAcceptedWork,
  KnowledgeAcceptedWorkReviewResult,
  KnowledgeItem,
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
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0176: a team finishes reviewing accepted work after a knowledge correction. Receipts are
 * arranged as the worker commits them (ADR-0160); acceptances, corrections and decisions go
 * through the public API as real Keycloak users under RLS:
 *
 * - two teammates racing to create a follow-up: one task; "no change" racing a follow-up: one
 *   decision, returned to the second caller;
 * - the decision, its author and linked task are shown to other readers, for that correction
 *   only: a new lineage head is a fresh review, and a stale head is refused;
 * - a different run of the same task, a run predating receipts, a newly restricted successor and
 *   another tenant: not found, no task, nothing revealed through counts;
 * - an auditor cannot decide; the database guard refuses a decision about another run.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
const migrated = new Map<ApiClient, ApiClient>();
let api: RustTestApi;
let su: pg.Client;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let tenant: string;
let agentId: string;
let userId: string;
let daveId: string;

type Item = ReturnType<typeof KnowledgeItem.parse>;
type Revisit = ReturnType<typeof KnowledgeAcceptedWork.parse>;
const create = async (body: Record<string, unknown>): Promise<Item> =>
  KnowledgeItem.parse(
    (await alice.post(`/v1/companies/${p.company}/knowledge`, body, h).expect(201)).body,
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
const revisit = async (id: string, who: ApiClient = alice): Promise<Revisit> =>
  KnowledgeAcceptedWork.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/knowledge/${id}/accepted-work`, h),
  );
/** The correction exactly as a row shows it. */
const shown = (r: Revisit) => {
  const c = r.correction;
  if (!c) throw new Error('no correction shown');
  return c.kind === 'superseded'
    ? {
        kind: 'superseded' as const,
        successorId: c.successor.id,
        currentId: c.current.id,
        currentInvalidated: c.current.status === 'invalidated',
      }
    : { kind: 'invalidated' as const };
};
const decide = (who: ApiClient, id: string, body: Record<string, unknown>, headers = h) =>
  (who === alice ? alice : migrated.get(who)!).post(
    `/v1/knowledge/${id}/accepted-work/reviews`,
    body,
    headers,
  );

async function task(title: string) {
  const t = await alice
    .post(`/v1/projects/${p.analyticsProject}/tasks`, { title, acceptanceCriteria: ['Done'] }, h)
    .expect(201);
  return t.body.id as string;
}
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
/** The task put in review, then accepted by Dave naming `reviewedRunId`; its transition id. */
async function accept(taskId: string, reviewedRunId: string) {
  for (const state of ['ready', 'running', 'in_review'])
    await su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, state]);
  const d = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as {
    task: { version: number };
  };
  await dave
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match the ledger', reviewedRunId },
      { ...h, 'If-Match': `"${d.task.version}"` },
    )
    .expect(200);
  const { rows } = await su.query<{ transition_id: string }>(
    `SELECT transition_id FROM task_acceptance_receipts WHERE task_id = $1`,
    [taskId],
  );
  return rows[0]?.transition_id ?? '';
}
/** An accepted task whose reviewed run received `versionId`: [task, transition, run]. */
async function acceptedReceiving(title: string, versionId: string) {
  const t = await task(title);
  const run = await storedRun(t);
  await search(run, 2, [versionId]);
  return [t, await accept(t, run), run] as const;
}
const taskCount = async () =>
  Number(
    (await su.query(`SELECT count(*) FROM tasks WHERE tenant_id = $1`, [tenant])).rows[0]?.count,
  );
const reviewRows = async (knowledgeId: string) =>
  (
    await su.query(
      `SELECT * FROM knowledge_acceptance_reviews WHERE knowledge_item_id = $1 ORDER BY created_at`,
      [knowledgeId],
    )
  ).rows;

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `knowledge-accepted-work-reviews-${randomUUID()}` });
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
  tenant = await createTenant(alice, 'knowledge-accepted-work-reviews');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'knowledge-accepted-work-reviews-other') };
  userId = (await alice.get('/v1/me').expect(200)).body.id as string;
  daveId = (await dave.get('/v1/me').expect(200)).body.id as string;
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

describe('reviewing accepted work after a knowledge correction (ADR-0176)', () => {
  let rate: Item;
  let taskA: string;
  let trA: string;
  let trB: string;
  let trD: string;
  let trL: string;

  it('two teammates racing to create a follow-up get one task and one decision', async () => {
    rate = await create({ kind: 'decision', title: 'VAT rate is 19%', body: 'Use 19%.' });
    [taskA, trA] = await acceptedReceiving('Invoice totals', rate.id);
    [, trB] = await acceptedReceiving('Credit note totals', rate.id);
    // D: only another attempt received it; the reviewed run did not.
    const taskD = await task('Refund export');
    await search(await storedRun(taskD), 2, [rate.id]);
    trD = await accept(taskD, await storedRun(taskD));
    // L: a reviewed run whose search predates receipts.
    const taskL = await task('Legacy ledger');
    const legacy = await storedRun(taskL);
    await event(legacy, 4, 'TOOL_SUCCEEDED', { tool: 'knowledge_search', resultPreview: '{}' });
    trL = await accept(taskL, legacy);
    await supersede(rate.id, { title: 'VAT rate is 20%', body: 'Use 20%.' });

    const view = await revisit(rate.id);
    expect(view.total).toBe(2);
    expect(view.items.every((i) => i.review === null)).toBe(true);
    const before = await taskCount();
    const body = (title: string) => ({
      outcome: 'follow_up',
      transitionId: trA,
      correction: shown(view),
      title,
      acceptanceCriteria: ['Invoice totals use the corrected VAT rate'],
    });
    const [r1, r2] = await Promise.all([
      decide(alice, rate.id, body('Recheck invoice totals (Alice)')),
      decide(dave, rate.id, body('Recheck invoice totals (Dave)')),
    ]);
    expect([r1.status, r2.status].sort()).toEqual([200, 201]);
    const a1 = KnowledgeAcceptedWorkReviewResult.parse(r1.body);
    const a2 = KnowledgeAcceptedWorkReviewResult.parse(r2.body);
    expect([a1.created, a2.created].sort()).toEqual([false, true]);
    expect(a1.review).toEqual(a2.review);
    expect(await taskCount()).toBe(before + 1);
    expect(await reviewRows(rate.id)).toHaveLength(1);
    const won = a1.created ? a1 : a2;
    expect(won.review).toMatchObject({ outcome: 'follow_up', reason: null, transitionId: trA });
    const followUp = won.review.followUp;
    expect(followUp?.state).toBe('proposed');
    // The new task holds only what the person wrote, in the accepted task's project.
    const { rows } = await su.query(
      `SELECT project_id, title, description, acceptance_criteria, source FROM tasks WHERE id = $1`,
      [followUp?.taskId],
    );
    expect(rows[0]).toMatchObject({
      project_id: p.analyticsProject,
      description: '',
      acceptance_criteria: ['Invoice totals use the corrected VAT rate'],
      source: 'human',
    });
    expect(JSON.stringify(rows[0])).not.toContain('VAT rate is');
    // A later identical submission changes nothing and answers with the decision.
    const again = await decide(dave, rate.id, body('A third task')).expect(200);
    expect(KnowledgeAcceptedWorkReviewResult.parse(again.body)).toEqual({
      created: false,
      review: won.review,
    });
    expect(await taskCount()).toBe(before + 1);
  });

  it('"no change" racing a follow-up: one decision, returned to the second caller', async () => {
    const view = await revisit(rate.id);
    const before = await taskCount();
    const [r1, r2] = await Promise.all([
      decide(alice, rate.id, {
        outcome: 'no_change',
        transitionId: trB,
        correction: shown(view),
        reason: 'Credit notes never apply VAT.',
      }),
      decide(dave, rate.id, {
        outcome: 'follow_up',
        transitionId: trB,
        correction: shown(view),
        title: 'Recheck credit notes',
        acceptanceCriteria: ['Credit notes use 20%'],
      }),
    ]);
    const a1 = KnowledgeAcceptedWorkReviewResult.parse(r1.body);
    const a2 = KnowledgeAcceptedWorkReviewResult.parse(r2.body);
    expect([a1.created, a2.created].sort()).toEqual([false, true]);
    expect(a1.review).toEqual(a2.review);
    const winner = a1.created ? a1.review : a2.review;
    expect(await taskCount()).toBe(before + (winner.outcome === 'follow_up' ? 1 : 0));
    expect((await reviewRows(rate.id)).filter((r) => r.transition_id === trB)).toHaveLength(1);
  });

  it('shows the decision, its author and linked task to other readers', async () => {
    for (const who of [carol, dave, alice]) {
      const r = await revisit(rate.id, who);
      const row = r.items.find((i) => i.acceptance.transitionId === trA);
      expect(row?.review).toMatchObject({ outcome: 'follow_up' });
      expect(row?.review?.followUp?.title).toMatch(/^Recheck invoice totals/);
      expect([userId, daveId]).toContain(row?.review?.decidedBy);
      expect(r.items.find((i) => i.acceptance.transitionId === trB)?.review).not.toBeNull();
    }
    // An auditor reads but cannot decide.
    const view = await revisit(rate.id);
    await decide(carol, rate.id, {
      outcome: 'no_change',
      transitionId: trA,
      correction: shown(view),
      reason: 'x',
    }).expect(403);
  });

  it('a different run on the same task and a run predating receipts are not rows', async () => {
    const view = await revisit(rate.id);
    const before = await taskCount();
    for (const transitionId of [trD, trL, randomUUID()]) {
      const r = await decide(dave, rate.id, {
        outcome: 'follow_up',
        transitionId,
        correction: shown(view),
        title: 'Spurious',
        acceptanceCriteria: ['Never created'],
      }).expect(404);
      expect(r.body.code).toBe('not_found');
    }
    expect(await taskCount()).toBe(before);
    // The database guard refuses a decision naming another run than the acceptance reviewed.
    const other = await su.query(`SELECT id FROM agent_runs WHERE task_id = $1 LIMIT 1`, [taskA]);
    const c = shown(view);
    await expect(
      su.query(
        `INSERT INTO knowledge_acceptance_reviews (tenant_id, company_id, knowledge_item_id, transition_id, task_id, reviewed_run_id, correction_kind, successor_id, head_id, outcome, reason, created_by)
         SELECT tenant_id, company_id, $1, transition_id, task_id, $2, 'superseded', $3, $4, 'no_change', 'x', $5
           FROM task_acceptance_receipts WHERE transition_id = $6`,
        [
          rate.id,
          other.rows[0]?.id,
          c.kind === 'superseded' ? c.successorId : null,
          c.kind === 'superseded' ? c.currentId : null,
          userId,
          trD,
        ],
      ),
    ).rejects.toThrow(/reviewed|receipt/);
  });

  it('a new lineage head makes the row a fresh review and refuses the stale head', async () => {
    const old = await revisit(rate.id);
    const successor = (await get(rate.id)).supersededBy ?? '';
    await supersede(successor, { body: 'Use 20% from January.' });
    const before = await taskCount();
    const stale = await decide(dave, rate.id, {
      outcome: 'follow_up',
      transitionId: trA,
      correction: shown(old),
      title: 'Stale',
      acceptanceCriteria: ['Never created'],
    }).expect(409);
    expect(stale.body.code).toBe('knowledge_correction_changed');
    expect(await taskCount()).toBe(before);
    const fresh = await revisit(rate.id);
    expect(fresh.items.map((i) => i.review)).toEqual([null, null]);
    // The earlier decisions stay as history.
    expect(await reviewRows(rate.id)).toHaveLength(2);
    const r = await decide(dave, rate.id, {
      outcome: 'no_change',
      transitionId: trA,
      correction: shown(fresh),
      reason: 'The January change does not affect past invoices.',
    }).expect(201);
    expect(KnowledgeAcceptedWorkReviewResult.parse(r.body).review).toMatchObject({
      outcome: 'no_change',
      reason: 'The January change does not affect past invoices.',
      followUp: null,
      decidedBy: daveId,
    });
    expect(
      (await revisit(rate.id, carol)).items.find((i) => i.acceptance.transitionId === trA)?.review
        ?.outcome,
    ).toBe('no_change');
  });

  it('a newly restricted successor hides the row and refuses a member, no task', async () => {
    const terms = await create({ kind: 'summary', title: 'Supplier terms', body: 'Net 30.' });
    const [t, tr] = await acceptedReceiving('Supplier invoices', terms.id);
    await supersede(terms.id, { body: 'Net 40.' });
    const seen = await revisit(terms.id, dave);
    expect(seen.total).toBe(1);
    // Now restricted: the successor itself is replaced by a restricted version.
    const successor = (await get(terms.id)).supersededBy ?? '';
    await supersede(successor, { classification: 'restricted', body: 'Net 45.' });
    const owner = await revisit(terms.id);
    const before = await taskCount();
    for (const correction of [shown(seen), shown(owner)]) {
      const r = await decide(dave, terms.id, {
        outcome: 'follow_up',
        transitionId: tr,
        correction,
        title: 'Spurious',
        acceptanceCriteria: ['Never created'],
      }).expect(404);
      expect(JSON.stringify(r.body)).not.toContain(t);
    }
    expect(await taskCount()).toBe(before);
    // The owner can decide; members and auditors still see nothing, not even a count.
    await decide(alice, terms.id, {
      outcome: 'no_change',
      transitionId: tr,
      correction: shown(owner),
      reason: 'Restricted terms; reviewed by finance.',
    }).expect(201);
    expect((await revisit(terms.id)).items[0]?.review?.outcome).toBe('no_change');
    for (const who of [dave, carol]) {
      const r = await revisit(terms.id, who);
      expect(r).toMatchObject({ total: 0, items: [], correction: null });
      expect(JSON.stringify(r)).not.toContain('finance');
    }
  });

  it('an invalidation is decided against the invalidation; a superseded claim is refused', async () => {
    const policy = await create({ kind: 'summary', title: 'Refund window', body: '30 days.' });
    const [, tr] = await acceptedReceiving('Refund policy page', policy.id);
    await invalidate(policy.id, 'The refund window was never 30 days.');
    const view = await revisit(policy.id);
    expect(shown(view)).toEqual({ kind: 'invalidated' });
    const wrong = await decide(dave, policy.id, {
      outcome: 'no_change',
      transitionId: tr,
      correction: {
        kind: 'superseded',
        successorId: policy.id,
        currentId: policy.id,
        currentInvalidated: false,
      },
      reason: 'x',
    }).expect(409);
    expect(wrong.body.code).toBe('knowledge_correction_changed');
    await decide(dave, policy.id, {
      outcome: 'no_change',
      transitionId: tr,
      correction: { kind: 'invalidated' },
      reason: 'The page states no window.',
    }).expect(201);
    // A current version has nothing to review.
    const current = await create({ kind: 'summary', title: 'Opening hours', body: '9-5.' });
    const [, trc] = await acceptedReceiving('Opening hours page', current.id);
    await decide(dave, current.id, {
      outcome: 'no_change',
      transitionId: trc,
      correction: { kind: 'invalidated' },
      reason: 'x',
    }).expect(404);
  });

  it('validates input; another tenant and a non-member find nothing', async () => {
    const view = await revisit(rate.id);
    const ok = {
      outcome: 'no_change',
      transitionId: trA,
      correction: shown(view),
      reason: 'Fine.',
    };
    await decide(dave, rate.id, { ...ok, extra: 1 }).expect(400);
    await decide(dave, rate.id, { ...ok, reason: '   ' }).expect(400);
    await decide(dave, rate.id, {
      outcome: 'follow_up',
      transitionId: trA,
      correction: shown(view),
      title: 'No criteria',
      acceptanceCriteria: [],
    }).expect(400);
    await decide(dave, 'not-a-uuid', ok).expect(400);
    await decide(bob, rate.id, ok, bh).expect(404);
    const r = await decide(bob, rate.id, ok);
    expect([403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain(taskA);
  });
});
