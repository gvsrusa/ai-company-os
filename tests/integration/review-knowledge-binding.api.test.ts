import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvitationCreated,
  KnowledgeItem,
  RUN_KNOWLEDGE_CHANGES_MAX,
  RunKnowledgeChanges,
  WorkQueuePage,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0186: an acceptance names the corrected knowledge its form showed for the reviewed run (the
 * keys of every visible corrected version, listed or not) and is refused, before the transition,
 * receipt or any event is written, when a version is corrected otherwise since. Receipts are
 * arranged as the worker commits them (ADR-0160); corrections, reads and acceptances go through
 * the public API as real Keycloak users under RLS. Covered: a correction in a second session while
 * the form is open (refused, refreshed, then exactly one acceptance); the reverse commit order
 * (the retrospective queue catches it, also when the correction started first and waited for the
 * acceptance's lock); a changed head with the same count; a head invalidated; a correction outside
 * the listed page; another run of the same task; a restricted successor (no count, no conflict);
 * "no specific run"; and the negative paths (other tenant, wrong role, wrong run, not an acceptance).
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
  const taskQueue = `review-knowledge-binding-${randomUUID()}`;
  native = await startNative(db.runtimeUrl, { TEMPORAL_TASK_QUEUE: taskQueue });
  api = await startRustApi(db, { taskQueue });
  su = new pg.Client({ connectionString: db.superUrl });
  await su.connect();
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'review-knowledge-binding');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'review-knowledge-binding-other') };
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

describe('accepting rechecks the reviewed run’s corrected knowledge (ADR-0186)', () => {
  it('refuses after a correction made while the form was open, then accepts once after reconfirmation', async () => {
    const v = await create({ kind: 'decision', title: 'VAT rate is 19%', body: 'Use 19%.' });
    const t = await task('Invoice totals');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    const opened = await changes(run);
    expect(opened).toMatchObject({ total: 0, correctionKeys: [] });

    // A teammate supersedes the version in a second session.
    await supersede(v.id, { title: 'VAT rate is 20%', body: 'Use 20%.' });
    const refused = await acceptAs(dave, t, bound(run, opened), 409);
    expect(refused.body).toMatchObject({
      code: 'review_knowledge_changed',
      errors: [{ path: 'reviewedKnowledge.correctionKeys' }],
    });
    expect(refused.body.detail).toMatch(/one version/);
    expect(await written(t)).toEqual(nothingWritten);

    // The refreshed panel shows it; accepting again with what is shown now is one acceptance.
    const refreshed = await changes(run);
    expect(refreshed.total).toBe(1);
    expect(refreshed.items.map((i) => i.version.id)).toEqual([v.id]);
    expect(refreshed.correctionKeys).toHaveLength(1);
    await acceptAs(dave, t, bound(run, refreshed), 200);
    expect(await written(t)).toEqual({ transitions: 1, receipts: 1, events: 1, state: 'accepted' });
    // Accepted knowingly after the correction: not in the retrospective queue.
    const queue = WorkQueuePage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?kind=knowledge_correction&limit=100`, h)
          .expect(200)
      ).body,
    );
    expect(queue.items.find((i) => i.record.id === v.id)).toBeUndefined();
  });

  it('reverse commit order: an acceptance before the correction is caught by the retrospective queue', async () => {
    const v = await create({ kind: 'decision', title: 'Refund window', body: '30 days.' });
    const t = await task('Refund export');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    await acceptAs(dave, t, bound(run, await changes(run)), 200);
    await supersede(v.id, { title: 'Refund window', body: '14 days.' });
    const queue = WorkQueuePage.parse(
      (
        await alice
          .at(native.publicUrl)
          .get(`/v1/tenants/${tenant}/work-queue?kind=knowledge_correction&limit=100`, h)
          .expect(200)
      ).body,
    );
    expect(queue.items.find((i) => i.record.id === v.id)?.knowledgeCorrection?.outstanding).toBe(1);
  });

  it('a correction that waited for the acceptance’s lock is timed after it, so the queue catches it', async () => {
    const v = await create({ kind: 'decision', title: 'Shipping cutoff', body: '2 pm.' });
    const t = await task('Shipping labels');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    // Stand in for an acceptance holding the run's versions FOR SHARE while it commits.
    const hold = new pg.Client({ connectionString: db.superUrl });
    await hold.connect();
    try {
      await hold.query('BEGIN');
      await hold.query(`SELECT id FROM knowledge_items WHERE id = $1 FOR SHARE`, [v.id]);
      const cur = await get(v.id);
      const pending = alice
        .patch(`/v1/knowledge/${v.id}`, { body: '3 pm.' }, { ...h, 'If-Match': `"${cur.version}"` })
        .then((r) => r);
      await new Promise((r) => setTimeout(r, 400));
      const released = (await hold.query<{ at: Date }>(`SELECT clock_timestamp() AS at`)).rows[0]
        ?.at;
      await hold.query('COMMIT');
      const res = await pending;
      expect(res.status).toBe(200);
      const successor = KnowledgeItem.parse(res.body);
      const { rows } = await su.query<{ created_at: Date }>(
        `SELECT created_at FROM knowledge_items WHERE id = $1`,
        [successor.id],
      );
      expect(released).toBeInstanceOf(Date);
      expect(rows[0]?.created_at.getTime()).toBeGreaterThan(released?.getTime() ?? Infinity);
    } finally {
      await hold.end();
    }
  });

  it('an acceptance waiting on an in-flight correction sees it once it commits and is refused', async () => {
    const v = await create({ kind: 'decision', title: 'Tax region', body: 'EU.' });
    const t = await task('Tax report');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    const opened = await changes(run);
    const fix = new pg.Client({ connectionString: db.superUrl });
    await fix.connect();
    try {
      await fix.query('BEGIN');
      await fix.query(
        `UPDATE knowledge_items SET status = 'invalidated', invalidation_reason = 'Wrong region',
                invalidated_by = $2, invalidated_at = clock_timestamp() WHERE id = $1`,
        [v.id, userId],
      );
      const at = await version(t);
      const pending = dave
        .at(native.publicUrl)
        .post(
          `/v1/tasks/${t}/transitions`,
          { to: 'accepted', reason: 'Totals match', noEvidenceCited: true, ...bound(run, opened) },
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
  });

  it('a changed head with the same count, and an invalidated head, are refused', async () => {
    const v = await create({ kind: 'decision', title: 'Currency', body: 'EUR.' });
    const s1 = await supersede(v.id, { body: 'EUR and GBP.' });
    const t = await task('Currency report');
    const run = await storedRun(t);
    await search(run, 2, [v.id]);
    await inReview(t);
    const opened = await changes(run);
    expect(opened.total).toBe(1);
    const s2 = await supersede(s1.id, { body: 'EUR, GBP and CHF.' });
    const now = await changes(run);
    expect(now.total).toBe(1); // the same count
    expect(now.correctionKeys).not.toEqual(opened.correctionKeys);
    await acceptAs(dave, t, bound(run, opened), 409);
    await invalidate(s2.id, 'Currencies come from the ledger now');
    await acceptAs(dave, t, bound(run, now), 409);
    expect(await written(t)).toEqual(nothingWritten);
    await acceptAs(dave, t, bound(run, await changes(run)), 200);
  });

  it('a correction outside the listed page is still compared', async () => {
    const versions: Item[] = [];
    for (let i = 0; i <= RUN_KNOWLEDGE_CHANGES_MAX; i += 1)
      versions.push(await create({ kind: 'decision', title: `Rule ${i}`, body: `Rule ${i}.` }));
    const t = await task('Rule audit');
    const run = await storedRun(t);
    // The last one is the earliest received: it falls outside the listed (latest) page.
    for (let i = 0; i < versions.length; i += 10)
      await search(
        run,
        2 + i / 10,
        versions.slice(i, i + 10).map((x) => x.id),
        i,
      );
    for (const x of versions.slice(0, -1)) await supersede(x.id, { body: `${x.title}, revised.` });
    await inReview(t);
    const opened = await changes(run);
    expect(opened.total).toBe(RUN_KNOWLEDGE_CHANGES_MAX);
    const last = versions.at(-1);
    if (!last) throw new Error('no versions');
    await supersede(last.id, { body: 'Rule revised.' });
    const now = await changes(run);
    expect(now.total).toBe(RUN_KNOWLEDGE_CHANGES_MAX + 1);
    expect(now.items).toHaveLength(RUN_KNOWLEDGE_CHANGES_MAX);
    expect(now.items.map((i) => i.version.id)).not.toContain(last.id);
    await acceptAs(dave, t, bound(run, opened), 409);
    await acceptAs(dave, t, bound(run, now), 200);
  });

  it('only the reviewed run counts: another run of the same task never conflicts', async () => {
    const v = await create({ kind: 'decision', title: 'Discount cap', body: '10%.' });
    const t = await task('Discount export');
    const reviewed = await storedRun(t);
    const other = await storedRun(t);
    await search(other, 2, [v.id]);
    await inReview(t);
    const opened = await changes(reviewed);
    await supersede(v.id, { body: '15%.' });
    expect((await changes(other)).total).toBe(1);
    // Naming the other run's knowledge for the reviewed run is a field error.
    const wrong = await acceptAs(
      dave,
      t,
      {
        reviewedRunId: reviewed,
        reviewedKnowledge: { basis: 'run', runId: other, correctionKeys: [] },
      },
      400,
    );
    expect(wrong.body.errors).toEqual([
      expect.objectContaining({ path: 'reviewedKnowledge.runId' }),
    ]);
    await acceptAs(dave, t, bound(reviewed, opened), 200);
  });

  it('a restricted successor adds no count and no conflict for a member', async () => {
    const v = await create({ kind: 'decision', title: 'Payout day', body: 'Friday.' });
    const shownOnce = await create({ kind: 'decision', title: 'Payout bank', body: 'Bank A.' });
    const s1 = await supersede(shownOnce.id, { body: 'Bank B.' });
    const t = await task('Payout run');
    const run = await storedRun(t);
    await search(run, 2, [v.id, shownOnce.id]);
    await inReview(t);
    const opened = await changes(run);
    expect(opened.total).toBe(1);
    // A restricted replacement of a current version, and of a visible head.
    await supersede(v.id, { body: 'Thursday.', classification: 'restricted' });
    await supersede(s1.id, { body: 'Bank C.', classification: 'restricted' });
    const member = await changes(run);
    expect(member).toMatchObject({ total: 0, items: [], correctionKeys: [] });
    // The owner may read them: both versions are corrected for her.
    expect((await changes(run, alice)).total).toBe(2);
    // What the member was shown first still accepts: nothing they can see changed.
    await acceptAs(dave, t, bound(run, opened), 200);
  });

  it('no specific run, wrong role, another tenant and a non-acceptance', async () => {
    const t = await task('Ledger sync');
    const run = await storedRun(t);
    await inReview(t);
    // "No specific run" names no run's knowledge; with a run named it is a field error.
    const both = await acceptAs(
      dave,
      t,
      {
        reviewedRunId: run,
        reviewedKnowledge: { basis: 'no_run' },
      },
      400,
    );
    expect(both.body.errors).toEqual([
      expect.objectContaining({ path: 'reviewedKnowledge.basis' }),
    ]);
    // A malformed key is refused by the contract.
    await acceptAs(
      dave,
      t,
      {
        reviewedRunId: run,
        reviewedKnowledge: { basis: 'run', runId: run, correctionKeys: ['not-a-key'] },
      },
      400,
    );
    // Only an acceptance names reviewed knowledge.
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t}/transitions`,
        {
          to: 'ready',
          reason: 'Needs another pass',
          reviewedRunId: run,
          reviewedKnowledge: { basis: 'run', runId: run, correctionKeys: [] },
        },
        { ...h, 'If-Match': `"${await version(t)}"` },
      )
      .expect(400);
    // An auditor cannot accept; another tenant cannot see the task or the run.
    await acceptAs(carol, t, bound(run, await changes(run)), 403);
    await acceptAs(bob, t, bound(run, await changes(run)), 404, bh);
    await bob.get(`/v1/agent-runs/${run}/knowledge-changes`, bh).expect(404);
    // A stale task version is still 412.
    await dave
      .at(native.publicUrl)
      .post(
        `/v1/tasks/${t}/transitions`,
        {
          to: 'accepted',
          reason: 'ok',
          noEvidenceCited: true,
          reviewedKnowledge: { basis: 'no_run' },
        },
        { ...h, 'If-Match': `"${(await version(t)) - 1}"` },
      )
      .expect(412);
    expect(await written(t)).toEqual(nothingWritten);
    await acceptAs(dave, t, { reviewedKnowledge: { basis: 'no_run' } }, 200);
  });
});
