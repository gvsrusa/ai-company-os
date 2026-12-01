import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ExecutionPolicy,
  InvitationCreated,
  KnowledgeItem,
  RunKnowledgeChanges,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0190: an acceptance from an older client names the reviewed run but omits
 * `reviewedKnowledge`. It counts as having acknowledged no correction: a clean run, and a run
 * whose only correction sits behind a restricted successor, still accept; a visible correction is
 * refused (409 review_knowledge_changed) before any receipt, transition, summary or dependent
 * start; both commit orders of a racing correction either refuse or reach the retrospective
 * queue; "no run named" is unchanged. Receipts are arranged as the worker commits them
 * (ADR-0160); everything else goes through the public API as real Keycloak users under RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let su: pg.Client;
let alice: ApiClient; // owner: creates tasks and corrects knowledge (the "second session")
let dave: ApiClient; // member: the reviewer
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant's owner
let p: Portfolio;
let h: Record<string, string>;
let bh: Record<string, string>;
let tenant: string;
let agentId: string;
let userId: string;

type Item = ReturnType<typeof KnowledgeItem.parse>;
type Changes = ReturnType<typeof RunKnowledgeChanges.parse>;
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
const changes = async (runId: string, who: ApiClient = dave): Promise<Changes> =>
  RunKnowledgeChanges.parse(
    (await who.get(`/v1/agent-runs/${runId}/knowledge-changes`, h).expect(200)).body,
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
/** One knowledge_search of the run returning `versions`; earlier ones were received later. */
async function search(runId: string, seq: number, versions: string[], older = 0) {
  await event(runId, seq, 'TOOL_SUCCEEDED', {
    tool: 'knowledge_search',
    resultPreview: '{}',
    knowledgeReceipts: { truncated: false },
  });
  for (const [i, v] of versions.entries())
    await su.query(
      `INSERT INTO knowledge_receipts (tenant_id, company_id, run_id, event_seq, position, knowledge_item_id, item_status, age_days, expired, received_at)
       VALUES ($1,$2,$3,$4,$5,$6,'current',0,false,now() - interval '1 minute' - make_interval(secs => $7))`,
      [tenant, p.company, runId, seq, i + 1, v, older + i + 1],
    );
}
async function inReview(taskId: string) {
  for (const state of ['ready', 'running', 'in_review'])
    await su.query(`UPDATE tasks SET state = $2 WHERE id = $1`, [taskId, state]);
}
const version = async (taskId: string) =>
  ((await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as { task: { version: number } })
    .task.version;
/** Accepts as `who` at the task's current version and expects `status`. */
async function acceptAs(
  who: ApiClient,
  taskId: string,
  body: Record<string, unknown>,
  status: number,
  headers = h,
) {
  const at = await version(taskId);
  return who
    .at(native.publicUrl)
    .post(
      `/v1/tasks/${taskId}/transitions`,
      { to: 'accepted', reason: 'Totals match the ledger', noEvidenceCited: true, ...body },
      { ...headers, 'If-Match': `"${at}"` },
    )
    .expect(status);
}
const bound = (runId: string, c: Changes) => ({
  reviewedRunId: runId,
  reviewedKnowledge: { basis: 'run', runId, correctionKeys: c.correctionKeys },
});
/** What an acceptance would have written: transitions to accepted, receipts and their events. */
async function written(taskId: string) {
  const q = async (sql: string) => Number((await su.query(sql, [taskId])).rows[0]?.n ?? 0);
  return {
    transitions: await q(
      `SELECT count(*) AS n FROM task_transitions WHERE task_id = $1 AND to_state = 'accepted'`,
    ),
    receipts: await q(`SELECT count(*) AS n FROM task_acceptance_receipts WHERE task_id = $1`),
    events: await q(
      `SELECT count(*) AS n FROM outbox_events WHERE aggregate_id = $1 AND event_type = 'TaskTransitioned' AND payload->>'to' = 'accepted'`,
    ),
    state: (await su.query<{ state: string }>(`SELECT state FROM tasks WHERE id = $1`, [taskId]))
      .rows[0]?.state,
  };
}
const nothingWritten = { transitions: 0, receipts: 0, events: 0, state: 'in_review' };

beforeAll(async () => {
  db = await createTestDatabase();
  const taskQueue = `review-knowledge-omitted-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  su = new pg.Client({ connectionString: db.superUrl });
  await su.connect();
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'review-knowledge-omitted');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'review-knowledge-omitted-other') };
  userId = (await alice.get('/v1/me').expect(200)).body.id as string;
  // The dependents' authorizations need a route the policy allows.
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['knowledge_search'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 3,
        maxToolCalls: 10,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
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

/** An acceptance as an older client sends it: the reviewed run, no `reviewedKnowledge`. */
const legacy = (runId: string) => ({ reviewedRunId: runId });
const queueHas = async (versionId: string) => {
  const queue = WorkQueuePage.parse(
    (
      await alice
        .at(native.publicUrl)
        .get(`/v1/tenants/${tenant}/work-queue?kind=knowledge_correction&limit=100`, h)
        .expect(200)
    ).body,
  );
  return queue.items.find((i) => i.record.id === versionId)?.knowledgeCorrection?.outstanding ?? 0;
};
/** A dependent of `taskId` with an authorization to start once it is accepted. */
async function dependentWithIntent(taskId: string) {
  const dep = await task(`Follow-up of ${taskId.slice(0, 8)}`);
  await alice
    .post(`/v1/tasks/${dep}/dependencies`, { dependsOnTaskId: taskId, reason: 'needs it' }, h)
    .expect(201);
  const v = await version(dep);
  await alice
    .put(
      `/v1/tasks/${dep}/run-intent`,
      { agentId, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
      { ...h, 'If-Match': `"${v}"` },
    )
    .expect((r) => {
      if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    });
  return dep;
}
/** The dependent's pending intent and runs: untouched by a refused acceptance. */
async function dependentState(dep: string) {
  const intents = await su.query<{ state: string; run_id: string | null }>(
    `SELECT state, run_id FROM task_run_intents WHERE task_id = $1`,
    [dep],
  );
  const runs = await su.query(`SELECT 1 FROM agent_runs WHERE task_id = $1`, [dep]);
  return { intents: intents.rows, runs: runs.rowCount };
}
const knowledgeRows = async () =>
  Number(
    (
      await su.query<{ n: string }>(
        `SELECT count(*) AS n FROM knowledge_items WHERE tenant_id = $1`,
        [tenant],
      )
    ).rows[0]?.n ?? 0,
  );

describe('an acceptance that omits reviewedKnowledge counts as acknowledging no correction (ADR-0190)', () => {
  it('a clean run accepts as before', async () => {
    const v = await create({ kind: 'decision', title: 'Fiscal year', body: 'Calendar year.' });
    const t = await task('Fiscal export');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    await acceptAs(dave, t, legacy(run), 200);
    expect(await written(t)).toEqual({ transitions: 1, receipts: 1, events: 1, state: 'accepted' });
  });

  it('a visible correction refuses with the refresh path; nothing is written and no dependent starts', async () => {
    const v = await create({ kind: 'decision', title: 'Late fee', body: '2%.' });
    const t = await task('Late fees');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    const dep = await dependentWithIntent(t);
    await inReview(t);
    await supersede(v.id, { body: '3%.' });
    const before = { knowledge: await knowledgeRows(), dependent: await dependentState(dep) };
    expect(before.dependent).toEqual({ intents: [{ state: 'active', run_id: null }], runs: 0 });
    const refused = await acceptAs(dave, t, legacy(run), 409);
    expect(refused.body).toMatchObject({
      code: 'review_knowledge_changed',
      errors: [{ path: 'reviewedKnowledge' }],
    });
    expect(refused.body.detail).toMatch(/one version.*Nothing was accepted/);
    expect(await written(t)).toEqual(nothingWritten);
    expect({ knowledge: await knowledgeRows(), dependent: await dependentState(dep) }).toEqual(
      before,
    );
    // The reviewer refreshes and accepts with what is shown: one acceptance, the dependent starts.
    await acceptAs(dave, t, bound(run, await changes(run)), 200);
    expect(await written(t)).toEqual({ transitions: 1, receipts: 1, events: 1, state: 'accepted' });
    expect((await dependentState(dep)).intents[0]?.run_id).not.toBeNull();
  });

  it('an invalidated version refuses too', async () => {
    const v = await create({ kind: 'decision', title: 'Region', body: 'EU.' });
    const t = await task('Regional totals');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    await invalidate(v.id, 'Wrong region');
    await acceptAs(dave, t, legacy(run), 409);
    expect(await written(t)).toEqual(nothingWritten);
  });

  it('a correction behind a restricted successor is invisible to the reviewer and does not refuse', async () => {
    const v = await create({ kind: 'decision', title: 'Payroll day', body: 'The 25th.' });
    const t = await task('Payroll export');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    await supersede(v.id, { body: 'The 28th.', classification: 'restricted' });
    expect((await changes(run)).total).toBe(0);
    // The owner can see it: the version is corrected for her.
    expect((await changes(run, alice)).total).toBe(1);
    await acceptAs(dave, t, legacy(run), 200);
    expect(await written(t)).toMatchObject({ transitions: 1, state: 'accepted' });
  });

  it('no run named, and another run of the same task, are unchanged', async () => {
    const v = await create({ kind: 'decision', title: 'Rounding', body: 'Half up.' });
    const t = await task('Rounding check');
    const reviewed = await storedRun(t);
    const other = await storedRun(t);
    await search(other, 2, [v.id]);
    await inReview(t);
    await supersede(v.id, { body: 'Half even.' });
    // Only the reviewed run's knowledge counts.
    await acceptAs(dave, t, legacy(reviewed), 200);
    const t2 = await task('Rounding check, no run');
    const r2 = await storedRun(t2);
    await search(r2, 2, [v.id]);
    await inReview(t2);
    // An acceptance that names no run compares nothing (as before).
    await acceptAs(dave, t2, {}, 200);
  });

  it('negative paths: another tenant, wrong role, a stale version and a non-acceptance', async () => {
    const v = await create({ kind: 'decision', title: 'Cutover', body: 'Monday.' });
    const t = await task('Cutover plan');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    await supersede(v.id, { body: 'Tuesday.' });
    await acceptAs(bob, t, legacy(run), 404, bh);
    await acceptAs(carol, t, legacy(run), 403);
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t}/transitions`,
        { to: 'accepted', reason: 'ok', noEvidenceCited: true, ...legacy(run) },
        { ...h, 'If-Match': `"${(await version(t)) - 1}"` },
      )
      .expect(412);
    // Sending work back is no acceptance: no knowledge comparison.
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t}/transitions`,
        { to: 'ready', reason: 'Needs another pass', ...legacy(run) },
        { ...h, 'If-Match': `"${await version(t)}"` },
      )
      .expect(200);
    expect(await written(t)).toMatchObject({ transitions: 0, receipts: 0, state: 'ready' });
  });

  it('races in both lock orders: a correction is either refused against or reaches the retrospective queue', async () => {
    // Correction first, uncommitted: the acceptance waits on its lock, then sees it and refuses.
    {
      const v = await create({ kind: 'decision', title: 'Grace period', body: '5 days.' });
      const t = await task('Grace export');
      const run = await storedRun(t);
      await search(run, 2, [v.id]);
      await inReview(t);
      const fix = new pg.Client({ connectionString: db.superUrl });
      await fix.connect();
      try {
        await fix.query('BEGIN');
        await fix.query(
          `UPDATE knowledge_items SET status = 'invalidated', invalidation_reason = 'Wrong period',
                  invalidated_by = $2, invalidated_at = clock_timestamp() WHERE id = $1`,
          [v.id, userId],
        );
        const at = await version(t);
        const pending = dave
          .at(native.publicUrl)
          .post(
            `/v1/tasks/${t}/transitions`,
            { to: 'accepted', reason: 'Totals match', noEvidenceCited: true, ...legacy(run) },
            { ...h, 'If-Match': `"${at}"` },
          )
          .then((r) => r);
        await new Promise((r) => setTimeout(r, 400));
        await fix.query('COMMIT');
        const res = await pending;
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('review_knowledge_changed');
      } finally {
        await fix.end();
      }
      expect(await written(t)).toEqual(nothingWritten);
    }
    // Acceptance first: the correction that follows (or waited for its lock) reaches the queue.
    {
      const v = await create({ kind: 'decision', title: 'Billing cycle', body: 'Monthly.' });
      const t = await task('Billing export');
      const run = await storedRun(t);
      await search(run, 2, [v.id]);
      await inReview(t);
      await acceptAs(dave, t, legacy(run), 200);
      await supersede(v.id, { body: 'Weekly.' });
      expect(await queueHas(v.id)).toBe(1);
    }
    // Truly concurrent: whichever commits first, the outcome is one of the two above.
    for (let i = 0; i < 4; i += 1) {
      const v = await create({ kind: 'decision', title: `Rate ${i}`, body: 'Fixed.' });
      const t = await task(`Rate export ${i}`);
      const run = await storedRun(t);
      await search(run, 2, [v.id]);
      await inReview(t);
      const cur = await get(v.id);
      const at = await version(t);
      const [acc, fix] = await Promise.all([
        dave
          .at(native.publicUrl)
          .post(
            `/v1/tasks/${t}/transitions`,
            { to: 'accepted', reason: 'Totals match', noEvidenceCited: true, ...legacy(run) },
            { ...h, 'If-Match': `"${at}"` },
          ),
        alice.patch(
          `/v1/knowledge/${v.id}`,
          { body: 'Floating.' },
          { ...h, 'If-Match': `"${cur.version}"` },
        ),
      ]);
      expect(fix.status).toBe(200);
      if (acc.status === 409) {
        expect(acc.body.code).toBe('review_knowledge_changed');
        expect(await written(t)).toEqual(nothingWritten);
      } else {
        expect(acc.status).toBe(200);
        expect(await queueHas(v.id)).toBe(1);
      }
    }
  });
});
