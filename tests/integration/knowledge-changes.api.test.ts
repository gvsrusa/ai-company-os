import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvitationCreated, KnowledgeItem, RunKnowledgeChanges } from '@aicos/contracts';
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
 * ADR-0166: "Knowledge changed since this run". Derived from a run's committed knowledge
 * receipts (ADR-0160, arranged here as the worker commits them: a knowledge_search success
 * event with the receipts marker and one receipt per returned version):
 *
 * - a version retrieved twice, then superseded: one entry, linked to both calls;
 * - a run that never received it: no entry;
 * - an invalidation without a successor (its reason and time);
 * - a successor restricted from a member: the whole lineage is hidden from the member's rows
 *   and counts, while the owner still sees it;
 * - a run whose search predates receipts: labelled unrecorded;
 * - reading the notice changes neither the task nor its history;
 * - another tenant: 404.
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
const create = async (body: Record<string, unknown>, who: ApiClient = dave): Promise<Item> =>
  KnowledgeItem.parse(
    (await who.post(`/v1/companies/${p.company}/knowledge`, body, h).expect(201)).body,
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
const changes = async (runId: string, who: ApiClient = alice) =>
  RunKnowledgeChanges.parse(
    await compareApiRead(migrated.get(who)!, who, `/v1/agent-runs/${runId}/knowledge-changes`, h),
  );

async function task(title: string) {
  const t = await alice
    .post(`/v1/projects/${p.analyticsProject}/tasks`, { title, acceptanceCriteria: ['Done'] }, h)
    .expect(201);
  return t.body.id as string;
}

/** A finished run of `taskId` as the worker records it: events at seq 0..n. */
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
async function search(runId: string, seq: number, versions: string[], at: string) {
  await event(runId, seq, 'TOOL_SUCCEEDED', {
    tool: 'knowledge_search',
    resultPreview: '{}',
    knowledgeReceipts: { truncated: false },
  });
  for (const [i, v] of versions.entries())
    await su.query(
      `INSERT INTO knowledge_receipts (tenant_id, company_id, run_id, event_seq, position, knowledge_item_id, item_status, age_days, expired, received_at)
       VALUES ($1,$2,$3,$4,$5,$6,'current',0,false,$7)`,
      [tenant, p.company, runId, seq, i + 1, v, at],
    );
}

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db, { taskQueue: `knowledge-changes-${randomUUID()}` });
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
  tenant = await createTenant(alice, 'knowledge-changes');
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
  bh = { 'X-Tenant-Id': await createTenant(bob, 'knowledge-changes-other') };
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

describe('knowledge changed since this run (ADR-0166)', () => {
  let taskId: string;
  let reviewed: string;
  let other: string;
  let rate: Item;
  let unchanged: Item;
  let rateNext: Item;

  it('a version retrieved twice and superseded before review: one entry linked to both calls', async () => {
    rate = await create({ kind: 'decision', title: 'VAT rate is 19%', body: 'Use 19%.' });
    unchanged = await create({ kind: 'summary', title: 'Invoice layout', body: 'A4.' });
    taskId = await task('Invoice totals');
    reviewed = await storedRun(taskId);
    await search(
      reviewed,
      3,
      [rate.id, unchanged.id],
      new Date(Date.now() - 120_000).toISOString(),
    );
    await search(reviewed, 6, [rate.id], new Date(Date.now() - 60_000).toISOString());
    // Before the correction, nothing changed.
    const before = await changes(reviewed);
    expect(before).toMatchObject({ total: 0, items: [], searches: 2, unrecordedSearches: 0 });

    rateNext = await supersede(rate.id, { title: 'VAT rate is 20%', body: 'Use 20%.' });
    const c = await changes(reviewed);
    expect(c.taskId).toBe(taskId);
    expect(c.total).toBe(1);
    expect(c.items).toHaveLength(1);
    const [entry] = c.items;
    expect(entry?.version).toMatchObject({ id: rate.id, status: 'superseded' });
    expect(entry?.correction).toMatchObject({
      kind: 'superseded',
      successor: { id: rateNext.id, title: 'VAT rate is 20%', status: 'current' },
      current: { id: rateNext.id },
    });
    expect(entry?.receipts).toBe(2);
    expect(entry?.retrievals.map((r) => [r.eventSeq, r.position])).toEqual([
      [3, 1],
      [6, 1],
    ]);
    // The inspector places of both calls (events 2 and 3 of the run).
    expect(entry?.retrievals.map((r) => r.place)).toEqual([
      { seq: 3, position: 2, pageAfter: -1 },
      { seq: 6, position: 3, pageAfter: -1 },
    ]);
    expect(entry?.retrievalsTruncated).toBe(false);
    // The auditor reads the same notice.
    expect((await changes(reviewed, carol)).items.map((i) => i.version.id)).toEqual([rate.id]);
  });

  it('a later correction of the successor keeps the received version and shows the head', async () => {
    const head = await supersede(rateNext.id, { body: 'Use 20% from January.' });
    const c = await changes(reviewed);
    expect(c.total).toBe(1);
    expect(c.items[0]?.correction).toMatchObject({
      kind: 'superseded',
      successor: { id: rateNext.id, status: 'superseded' },
      current: { id: head.id, status: 'current' },
    });
  });

  it('a run that never received the version has no notice', async () => {
    other = await storedRun(taskId);
    await search(other, 3, [unchanged.id], new Date().toISOString());
    const c = await changes(other);
    expect(c).toMatchObject({ total: 0, items: [], searches: 1, unrecordedSearches: 0 });
  });

  it('an invalidation without a successor, with its reason and time', async () => {
    const policy = await create({ kind: 'summary', title: 'Refund window', body: '30 days.' });
    await search(other, 9, [policy.id], new Date().toISOString());
    const cur = await get(policy.id);
    await alice
      .post(
        `/v1/knowledge/${policy.id}/invalidate`,
        { reason: 'The refund window was never 30 days.' },
        { ...h, 'If-Match': `"${cur.version}"` },
      )
      .expect(200);
    const c = await changes(other);
    expect(c.total).toBe(1);
    expect(c.items[0]?.version).toMatchObject({ id: policy.id, status: 'invalidated' });
    expect(c.items[0]?.correction).toMatchObject({
      kind: 'invalidated',
      reason: 'The refund window was never 30 days.',
    });
    expect(c.items[0]?.correction.kind === 'invalidated' && c.items[0].correction.at).toBeTruthy();
  });

  it('a restricted successor hides the whole lineage from a member, rows and counts', async () => {
    const secret = await create({ kind: 'summary', title: 'Supplier terms', body: 'Net 30.' });
    await search(reviewed, 9, [secret.id], new Date().toISOString());
    await supersede(secret.id, { classification: 'restricted', body: 'Net 45.' });
    const owner = await changes(reviewed);
    expect(owner.total).toBe(2);
    expect(owner.items.map((i) => i.version.id).sort()).toEqual([rate.id, secret.id].sort());
    for (const who of [dave, carol]) {
      const c = await changes(reviewed, who);
      expect(c.total).toBe(1);
      expect(c.items.map((i) => i.version.id)).toEqual([rate.id]);
      expect(JSON.stringify(c)).not.toContain(secret.id);
    }
  });

  it('a run whose search predates receipts is labelled unrecorded', async () => {
    const old = await storedRun(taskId);
    await event(old, 4, 'TOOL_SUCCEEDED', { tool: 'knowledge_search', resultPreview: '{}' });
    const c = await changes(old);
    expect(c).toMatchObject({ total: 0, items: [], searches: 1, unrecordedSearches: 1 });
    expect(c.unrecorded).toEqual([{ seq: 4, position: 2, pageAfter: -1 }]);
  });

  it('reading the notice changes neither the task nor its history', async () => {
    const snapshot = async () => {
      const t = (await alice.get(`/v1/tasks/${taskId}`, h).expect(200)).body as {
        task: { version: number; state: string; updatedAt: string };
        transitions: unknown[];
      };
      const audits = await su.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM audit_events WHERE tenant_id = $1`,
        [tenant],
      );
      return { task: t.task, transitions: t.transitions.length, audits: audits.rows[0]?.n };
    };
    const before = await snapshot();
    await changes(reviewed);
    await changes(reviewed, dave);
    expect(await snapshot()).toEqual(before);
  });

  it('another tenant and a non-member find nothing', async () => {
    await migrated.get(bob)!.get(`/v1/agent-runs/${reviewed}/knowledge-changes`, bh).expect(404);
    const r = await migrated.get(bob)!.get(`/v1/agent-runs/${reviewed}/knowledge-changes`, h);
    expect([403, 404]).toContain(r.status);
    expect(JSON.stringify(r.body)).not.toContain(rate.id);
    await migrated
      .get(alice)!
      .get(`/v1/agent-runs/${randomUUID()}/knowledge-changes`, h)
      .expect(404);
  });
});
