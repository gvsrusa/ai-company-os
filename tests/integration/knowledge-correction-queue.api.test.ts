import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  KnowledgeAcceptedWork,
  KnowledgeAcceptedWorkReviewResult,
  KnowledgeItem,
  TaskKnowledgeOrigin,
  WorkQueuePage,
  queueLinkPath,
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
 * ADR-0181: unreviewed knowledge corrections in My Work, and the follow-up task's backlink.
 * Receipts are arranged as the worker commits them (ADR-0160); acceptances, corrections, decisions
 * and reads go through the public API as real Keycloak users under RLS:
 *
 * - one item per corrected version, counting exactly the ADR-0173 rows with no decision for the
 *   current correction (another run and a run predating receipts never count), equal to the
 *   version's own undecided list, overall and per project;
 * - two teammates deciding at once remove the row once, for both; a later head invalidation
 *   reopens it with a fresh waiting time;
 * - a restricted intermediate successor hides the item (and its count) from members;
 * - the follow-up's backlink resolves under the reader's permissions: a member who can open the
 *   task sees no provenance (and no hint) when the lineage is restricted; another tenant, nothing.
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
const revisit = async (id: string, who: ApiClient = alice, query = ''): Promise<Revisit> =>
  KnowledgeAcceptedWork.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/knowledge/${id}/accepted-work${query}`, h),
  );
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
const decide = (who: ApiClient, id: string, body: Record<string, unknown>) =>
  (who === alice ? alice : migrated.get(who)!).post(
    `/v1/knowledge/${id}/accepted-work/reviews`,
    body,
    h,
  );
/** The caller's knowledge-correction items (optionally in one project), all pages. */
async function queue(who: ApiClient, project?: string, headers = h) {
  const q = new URLSearchParams({ kind: 'knowledge_correction', limit: '100' });
  if (project) q.set('project', project);
  const r = await who
    .at(native.publicUrl)
    .get(`/v1/tenants/${headers['X-Tenant-Id']}/work-queue?${q.toString()}`, headers)
    .expect(200);
  return WorkQueuePage.parse(r.body).items;
}
const itemFor = async (who: ApiClient, knowledgeId: string, project?: string) =>
  (await queue(who, project)).find((i) => i.record.id === knowledgeId);
const origin = async (who: ApiClient, taskId: string) =>
  TaskKnowledgeOrigin.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/tasks/${taskId}/knowledge-origin`, h),
  );

async function task(title: string, project = p.analyticsProject) {
  const t = await alice
    .post(`/v1/projects/${project}/tasks`, { title, acceptanceCriteria: ['Done'] }, h)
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
async function acceptedReceiving(title: string, versionId: string, project?: string) {
  const t = await task(title, project);
  const run = await storedRun(t);
  await search(run, 2, [versionId]);
  return [t, await accept(t, run)] as const;
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `knowledge-correction-queue-${randomUUID()}` });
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
  tenant = await createTenant(alice, 'knowledge-correction-queue');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'knowledge-correction-queue-other') };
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

describe('unreviewed knowledge corrections in My Work (ADR-0181)', () => {
  let rate: Item;
  let trA: string;
  let trB: string;
  let followUp: string;

  it('lists one item per corrected version, counting exactly its undecided rows', async () => {
    rate = await create({ kind: 'decision', title: 'VAT rate is 19%', body: 'Use 19%.' });
    [, trA] = await acceptedReceiving('Invoice totals', rate.id);
    [, trB] = await acceptedReceiving('Checkout totals', rate.id, p.commerceProject);
    // Another attempt of the same task received it, not the reviewed run.
    const taskD = await task('Refund export');
    await search(await storedRun(taskD), 2, [rate.id]);
    await accept(taskD, await storedRun(taskD));
    // A reviewed run whose search predates receipts.
    const taskL = await task('Legacy ledger');
    const legacy = await storedRun(taskL);
    await event(legacy, 4, 'TOOL_SUCCEEDED', { tool: 'knowledge_search', resultPreview: '{}' });
    await accept(taskL, legacy);
    // Not corrected yet: nothing to review.
    expect(await itemFor(alice, rate.id)).toBeUndefined();
    await supersede(rate.id, { title: 'VAT rate is 20%', body: 'Use 20%.' });

    for (const who of [alice, dave]) {
      const it = await itemFor(who, rate.id);
      expect(it).toMatchObject({
        kind: 'knowledge_correction',
        record: { type: 'knowledge_item', id: rate.id, title: 'VAT rate is 19%' },
        actor: { type: 'role', role: 'member' },
        project: null, // two projects wait
        link: { resource: 'knowledge', id: rate.id, anchor: 'accepted_work', companyId: p.company },
        knowledgeCorrection: {
          correction: 'superseded',
          currentInvalidated: false,
          outstanding: 2,
        },
      });
      expect(it?.knowledgeCorrection?.currentId).toBe((await get(rate.id)).supersededBy);
    }
    // The count is the version's own undecided list, overall and per project.
    expect((await revisit(rate.id, alice, '?review=undecided')).total).toBe(2);
    const inAnalytics = await itemFor(dave, rate.id, p.analyticsProject);
    expect(inAnalytics).toMatchObject({
      project: { id: p.analyticsProject },
      link: { projectId: p.analyticsProject },
      knowledgeCorrection: { outstanding: 1 },
    });
    if (!inAnalytics) throw new Error('missing');
    expect(queueLinkPath(tenant, inAnalytics.link, inAnalytics.record.id)).toBe(
      `/t/${tenant}/c/${p.company}/knowledge/${rate.id}?review=undecided&project=${p.analyticsProject}#revisit-h`,
    );
    const rows = await revisit(rate.id, dave, `?review=undecided&project=${p.analyticsProject}`);
    expect(rows.items.map((i) => i.acceptance.transitionId)).toEqual([trA]);
    expect(rows.total).toBe(1);
    // Roles that cannot decide, and another tenant, get no item.
    expect(await itemFor(carol, rate.id)).toBeUndefined();
    expect((await queue(bob, undefined, bh)).length).toBe(0);
  });

  it('two teammates deciding at once remove the row once, for everyone', async () => {
    const view = await revisit(rate.id);
    const [r1, r2] = await Promise.all([
      decide(alice, rate.id, {
        outcome: 'no_change',
        transitionId: trA,
        correction: shown(view),
        reason: 'Invoices already used 20%.',
      }),
      decide(dave, rate.id, {
        outcome: 'follow_up',
        transitionId: trA,
        correction: shown(view),
        title: 'Recheck invoice totals',
        acceptanceCriteria: ['Totals use the corrected rate'],
      }),
    ]);
    const a1 = KnowledgeAcceptedWorkReviewResult.parse(r1.body);
    const a2 = KnowledgeAcceptedWorkReviewResult.parse(r2.body);
    expect([a1.created, a2.created].sort()).toEqual([false, true]);
    for (const who of [alice, dave])
      expect((await itemFor(who, rate.id))?.knowledgeCorrection?.outstanding).toBe(1);
    expect(await itemFor(dave, rate.id, p.analyticsProject)).toBeUndefined();
    const rest = await revisit(rate.id, dave, '?review=undecided');
    expect(rest.items.map((i) => i.acceptance.transitionId)).toEqual([trB]);
    // The other row's decision empties the version's queue entry.
    const r = await decide(dave, rate.id, {
      outcome: 'follow_up',
      transitionId: trB,
      correction: shown(view),
      title: 'Recheck checkout totals',
      acceptanceCriteria: ['Checkout uses the corrected rate'],
    }).expect(201);
    followUp = KnowledgeAcceptedWorkReviewResult.parse(r.body).review.followUp?.taskId ?? '';
    for (const who of [alice, dave]) expect(await itemFor(who, rate.id)).toBeUndefined();
    expect((await revisit(rate.id, alice, '?review=undecided')).total).toBe(0);
  });

  it('the follow-up task links back to the acceptance and correction for readers', async () => {
    for (const who of [alice, dave, carol]) {
      const o = await origin(who, followUp);
      expect(o.origin).toMatchObject({
        knowledge: { id: rate.id, companyId: p.company, title: 'VAT rate is 19%' },
        correction: { kind: 'superseded', current: { invalidated: false } },
        stillCurrent: true,
        acceptance: { transitionId: trB, taskTitle: 'Checkout totals' },
      });
    }
    // Nothing from the knowledge entry is stored on the task.
    const { rows } = await su.query(
      `SELECT title, description, acceptance_criteria FROM tasks WHERE id = $1`,
      [followUp],
    );
    expect(JSON.stringify(rows[0])).not.toContain('VAT');
    // A task without such an origin, another tenant and a malformed id.
    expect((await origin(alice, await task('Unrelated'))).origin).toBeNull();
    await migrated.get(bob)!.get(`/v1/tasks/${followUp}/knowledge-origin`, bh).expect(404);
    await migrated.get(alice)!.get(`/v1/tasks/not-a-uuid/knowledge-origin`, h).expect(400);
  });

  it('a later head invalidation reopens every row, with a fresh waiting time', async () => {
    const before = (await revisit(rate.id)).correction;
    const head = (await get(rate.id)).supersededBy ?? '';
    await invalidate(head, 'The 20% rate was announced but never enacted.');
    const it = await itemFor(dave, rate.id);
    expect(it?.knowledgeCorrection).toMatchObject({
      correction: 'superseded',
      currentId: head,
      currentInvalidated: true,
      outstanding: 2,
    });
    expect(before?.kind === 'superseded' && it && it.waitingSince > before.at).toBe(true);
    expect((await revisit(rate.id, dave, '?review=undecided')).total).toBe(2);
    // The follow-up's backlink still names the correction it was decided against.
    expect((await origin(dave, followUp)).origin?.stillCurrent).toBe(false);
  });

  it('a restricted intermediate successor hides the item from members', async () => {
    const terms = await create({ kind: 'summary', title: 'Supplier terms', body: 'Net 30.' });
    const [, tr] = await acceptedReceiving('Supplier invoices', terms.id);
    const v2 = await supersede(terms.id, { classification: 'restricted', body: 'Net 40.' });
    await supersede(v2.id, { classification: 'internal', body: 'Net 45.' });
    expect((await itemFor(alice, terms.id))?.knowledgeCorrection?.outstanding).toBe(1);
    expect(await itemFor(dave, terms.id)).toBeUndefined();
    expect(await itemFor(dave, terms.id, p.analyticsProject)).toBeUndefined();
    expect(JSON.stringify(await queue(dave))).not.toContain(terms.id);
    expect((await revisit(terms.id, dave, '?review=undecided')).total).toBe(0);

    // The owner creates a follow-up; a member can open the task but sees no provenance hint.
    const r = await decide(alice, terms.id, {
      outcome: 'follow_up',
      transitionId: tr,
      correction: shown(await revisit(terms.id)),
      title: 'Recheck supplier invoices',
      acceptanceCriteria: ['Invoices use the current payment terms'],
    }).expect(201);
    const t = KnowledgeAcceptedWorkReviewResult.parse(r.body).review.followUp?.taskId ?? '';
    expect(await itemFor(alice, terms.id)).toBeUndefined();
    expect((await origin(alice, t)).origin?.knowledge.id).toBe(terms.id);
    await dave.get(`/v1/tasks/${t}`, h).expect(200);
    const hidden = await migrated.get(dave)!.get(`/v1/tasks/${t}/knowledge-origin`, h).expect(200);
    expect(hidden.body).toEqual({ taskId: t, origin: null });
    for (const res of [hidden, await dave.get(`/v1/tasks/${t}`, h).expect(200)]) {
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(terms.id);
      expect(text).not.toContain('Supplier terms');
      expect(text).not.toContain('Net 4');
    }
    expect((await origin(carol, t)).origin).toBeNull();
  });

  it('an invalidated version is one item until its rows are decided', async () => {
    const policy = await create({ kind: 'summary', title: 'Refund window', body: '30 days.' });
    const [, tr] = await acceptedReceiving('Refund policy page', policy.id);
    await invalidate(policy.id, 'The refund window was never 30 days.');
    expect((await itemFor(dave, policy.id))?.knowledgeCorrection).toMatchObject({
      correction: 'invalidated',
      currentId: null,
      outstanding: 1,
    });
    await decide(dave, policy.id, {
      outcome: 'no_change',
      transitionId: tr,
      correction: { kind: 'invalidated' },
      reason: 'The page states no window.',
    }).expect(201);
    expect(await itemFor(alice, policy.id)).toBeUndefined();
  });
});
