import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  KnowledgeItem,
  KnowledgeQuarantineList,
  KnowledgeQuarantineView,
  ReflectionProposal,
  ReflectionProposalList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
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
 * ADR-0199 / tasks 4b, R9: contain knowledge that was consumed and later found bad. Run A
 * receives a tagged source, run B receives it and a person promotes B's reflection into a
 * derived summary, run E receives only that derivative, and run C is already waiting for its
 * first model reply when an admin quarantines the source. Fresh retrieval then excludes the
 * source and the derivative; E is stopped at its next effect (its pending tool call); C proceeds
 * with the clean item only; old receipts and audit stay; a proposal citing the source cannot be
 * promoted; restricted derived versions stay hidden from other roles. Real PostgreSQL with RLS,
 * Keycloak, Temporal and the shipped Rust worker with a scripted model.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const queue = `quarantine-${randomUUID()}`;

type Msg = { role: string; content?: unknown };
const turns = (m: Msg[]) => m.filter((x) => x.role === 'assistant').length;
const has = (m: Msg[], marker: string) => JSON.stringify(m).includes(marker);
const model = new ScriptedModel((_s, messages) => {
  const m = messages as Msg[];
  const n = turns(m);
  const base = { promptTokens: 10, completionTokens: 10 };
  if (has(m, 'ROLE-EXPOSED')) {
    if (n === 0) return { ...base, toolCalls: [call('knowledge_search', { query: 'lyrebird' })] };
    // The quarantine lands while this reply is being produced; the tool call it asks for is the
    // run's next effect.
    if (n === 1) return { ...base, toolCalls: [call('task_details', {})], delayMs: 8000 };
    return { ...base, content: 'done' };
  }
  if (has(m, 'ROLE-CLEAN')) {
    if (n === 0)
      return {
        ...base,
        toolCalls: [call('knowledge_search', { query: 'zorbatag' })],
        delayMs: 8000,
      };
    return { ...base, content: 'done' };
  }
  // Readers (runs A and B).
  if (n === 0) return { ...base, toolCalls: [call('knowledge_search', { query: 'zorbatag' })] };
  return { ...base, content: 'done' };
});

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
type Item = ReturnType<typeof KnowledgeItem.parse>;
const create = async (body: Record<string, unknown>, who: ApiClient = alice): Promise<Item> =>
  KnowledgeItem.parse(
    (await who.post(`/v1/companies/${p.company}/knowledge`, body, h).expect(201)).body,
  );
const view = async (id: string, who: ApiClient = alice) =>
  KnowledgeQuarantineView.parse(
    (await who.get(`/v1/knowledge/${id}/quarantine`, h).expect(200)).body,
  );
const count = async (runId: string, type: string) =>
  (
    await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND type = $2',
      [runId, type],
    )
  )[0]!.n;
const received = async (runId: string) =>
  (
    await q<{ id: string }>(
      'SELECT DISTINCT knowledge_item_id::text AS id FROM knowledge_receipts WHERE run_id = $1',
      [runId],
    )
  )
    .map((r) => r.id)
    .sort();
const ended = (r: { state: string }) => !['queued', 'running'].includes(r.state);

async function agent(slug: string, marker: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Researcher',
          instructions: `Check company knowledge first. ${marker}`,
          allowedTools: ['knowledge_search', 'task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function start(title: string, agentId: string) {
  const task = (
    await alice
      .post(`/v1/projects/${p.analyticsProject}/tasks`, { title, description: 'Look it up.' }, h)
      .expect(201)
  ).body.id as string;
  await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [task]);
  return AgentRun.parse(
    (await alice.post(`/v1/tasks/${task}/runs`, { agentId }, h).expect(202)).body,
  ).id;
}
async function finished(title: string, agentId: string) {
  const id = await start(title, agentId);
  const done = await waitForRun(alice, tenant, id, ended, 60_000);
  expect(done.state).toBe('succeeded');
  return id;
}
const propose = (runId: string, body: Record<string, unknown>, who: ApiClient = dave) =>
  who.post(`/v1/agent-runs/${runId}/reflection-proposals`, body, {
    ...h,
    'Idempotency-Key': randomUUID(),
  });
const decide = (prop: { id: string; version: number }, body: object, who: ApiClient = dave) =>
  who.post(`/v1/reflection-proposals/${prop.id}/decision`, body, ifm(prop.version));
async function until(check: () => Promise<boolean>, what: string, ms = 30_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let source: Item; // X: the tagged source
let clean: Item; // Y: a clean item on the same topic
let memo: Item; // restricted, never given to agents
let summary: Item; // S: promoted from B's reflection, derived from X and Y
let secret: string; // Sr: a restricted promoted reflection, derived from X and Y
let pending: ReturnType<typeof ReflectionProposal.parse>; // from A, decided after the quarantine

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: queue });
  worker = await startTestWorker(db, queue, () => model);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'quarantine');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'quarantine-other') };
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
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['knowledge_search', 'task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 4,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  ids.reader = await agent('reader', 'ROLE-READER');
  ids.exposed = await agent('exposed', 'ROLE-EXPOSED');
  ids.clean = await agent('clean', 'ROLE-CLEAN');
  source = await create({
    kind: 'fact',
    title: 'Zorbatag supplier contact',
    body: 'The zorbatag supplier answers at the number in this record.',
    sourceType: 'document',
    sourceUri: 'https://example.test/zorbatag',
  });
  clean = await create({
    kind: 'summary',
    title: 'Zorbatag pricing note',
    body: 'Zorbatag prices are reviewed every quarter.',
  });
  memo = await create({
    kind: 'summary',
    title: 'Zorbatag board memo',
    body: 'Restricted zorbatag memo.',
    classification: 'restricted',
  });
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('knowledge provenance and quarantine (ADR-0199)', () => {
  it('records receipts, proposals with citations and promoted summaries derived from them', async () => {
    ids.runA = await finished('Run A reads the source', ids.reader!);
    ids.runB = await finished('Run B summarizes the source', ids.reader!);
    // Agents never receive restricted knowledge.
    expect(await received(ids.runA)).toEqual([source.id, clean.id].sort());
    expect(await received(ids.runB)).toEqual([source.id, clean.id].sort());

    // B's reflection: read-only until promoted; it cites exactly what B received.
    const proposed = ReflectionProposal.parse(
      (
        await propose(ids.runB, {
          title: 'Lyrebird summary of zorbatag',
          body: 'Lyrebird digest: what the zorbatag supplier record and pricing note say.',
        }).expect(201)
      ).body,
    );
    expect(proposed.state).toBe('proposed');
    expect(proposed.createdBy.you).toBe(true);
    expect(proposed.citations.map((c) => c.knowledgeId).sort()).toEqual(
      [source.id, clean.id].sort(),
    );
    expect(proposed.citations.every((c) => !c.withheld)).toBe(true);
    // Not in shared knowledge yet.
    const before = (
      await alice.get(`/v1/companies/${p.company}/knowledge/search?q=lyrebird`, h).expect(200)
    ).body as { items: unknown[] };
    expect(before.items).toEqual([]);
    // An auditor cannot propose or decide; a member cannot propose restricted knowledge.
    await propose(ids.runB, { title: 'x', body: 'y' }, carol).expect(403);
    await propose(ids.runB, { title: 'x', body: 'y', classification: 'restricted' }).expect(403);
    await decide(proposed, { decision: 'promote' }, carol).expect(403);
    await decide({ ...proposed, version: proposed.version + 1 }, { decision: 'promote' }).expect(
      412,
    );

    const promoted = ReflectionProposal.parse(
      (await decide(proposed, { decision: 'promote' }).expect(200)).body,
    );
    expect(promoted.state).toBe('promoted');
    summary = KnowledgeItem.parse(
      (await alice.get(`/v1/knowledge/${promoted.promotedItemId}`, h).expect(200)).body,
    );
    expect(summary).toMatchObject({ kind: 'summary', title: 'Lyrebird summary of zorbatag' });
    await decide(promoted, { decision: 'reject' }).expect(409);

    // An owner's restricted reflection of the same run.
    const restricted = ReflectionProposal.parse(
      (
        await propose(
          ids.runB,
          { title: 'Confidential owl brief', body: 'Owl brief.', classification: 'restricted' },
          alice,
        ).expect(201)
      ).body,
    );
    secret = ReflectionProposal.parse(
      (await decide(restricted, { decision: 'promote' }, alice).expect(200)).body,
    ).promotedItemId!;

    // A proposal from A, decided only after the quarantine; one rejected now.
    pending = ReflectionProposal.parse(
      (await propose(ids.runA, { title: 'Pending note', body: 'Pending.' }).expect(201)).body,
    );
    const rejected = ReflectionProposal.parse(
      (await propose(ids.runA, { title: 'Rejected note', body: 'No.' }).expect(201)).body,
    );
    const r = ReflectionProposal.parse(
      (await decide(rejected, { decision: 'reject', reason: 'Duplicate' }).expect(200)).body,
    );
    expect(r).toMatchObject({
      state: 'rejected',
      decisionReason: 'Duplicate',
      promotedItemId: null,
    });

    // Provenance: the summary names its sources; the source lists its derivatives.
    const sv = await view(summary.id);
    expect(sv.sources.map((s) => s.id).sort()).toEqual([source.id, clean.id].sort());
    const xv = await view(source.id);
    expect(xv.derived.map((d) => d.id).sort()).toEqual([summary.id, secret].sort());
    expect(xv.quarantine).toBeNull();
    expect(xv.withheld).toBe(false);
    expect(xv.exposedRuns.map((e) => e.runId).sort()).toEqual([ids.runA, ids.runB].sort());
  }, 180_000);

  it('quarantine: owners and admins only, current version, other tenants see nothing', async () => {
    await dave
      .post(`/v1/knowledge/${source.id}/quarantine`, { reason: 'Poisoned' }, ifm(source.version))
      .expect(403);
    await carol
      .post(`/v1/knowledge/${source.id}/quarantine`, { reason: 'Poisoned' }, ifm(source.version))
      .expect(403);
    await bob
      .post(
        `/v1/knowledge/${source.id}/quarantine`,
        { reason: 'Poisoned' },
        { ...bh, 'If-Match': `"${source.version}"` },
      )
      .expect(404);
    await bob.get(`/v1/knowledge/${source.id}/quarantine`, bh).expect(404);
    await bob.get(`/v1/companies/${p.company}/knowledge-quarantines`, bh).expect(404);
    await bob
      .post(
        `/v1/agent-runs/${ids.runA}/reflection-proposals`,
        { title: 'x', body: 'y' },
        { ...bh, 'Idempotency-Key': randomUUID() },
      )
      .expect(404);
    await alice
      .post(
        `/v1/knowledge/${source.id}/quarantine`,
        { reason: 'Poisoned' },
        ifm(source.version + 1),
      )
      .expect(412);
    await alice
      .post(`/v1/knowledge/${source.id}/quarantine`, { reason: 'Poisoned' }, h)
      .expect(428);
    await alice
      .post(`/v1/knowledge/${source.id}/quarantine`, { reason: '' }, ifm(source.version))
      .expect(400);
    expect(await q('SELECT 1 FROM knowledge_quarantines')).toEqual([]);
  });

  it('after the quarantine: retrieval excludes source and derivative, the exposed run stops, a clean run proceeds', async () => {
    ids.runE = await start('Run E uses the derivative', ids.exposed!);
    ids.runC = await start('Run C queued before quarantine', ids.clean!);
    // E received the derivative and its next model reply is being produced; C is still waiting
    // for its first reply.
    await until(
      async () =>
        (await count(ids.runE!, 'MODEL_REQUESTED')) >= 2 &&
        (await count(ids.runC!, 'MODEL_REQUESTED')) >= 1,
      'both runs to be mid-call',
    );
    expect(await received(ids.runE!)).toEqual([summary.id]);
    // A running run cannot be reflected on yet.
    const early = await propose(ids.runC!, { title: 'Too early', body: 'x' });
    expect([early.status, early.body.code]).toEqual([409, 'reflection_unavailable']);

    const quarantined = KnowledgeQuarantineView.parse(
      (
        await alice
          .post(
            `/v1/knowledge/${source.id}/quarantine`,
            { reason: 'Supplier record was forged' },
            ifm(source.version),
          )
          .expect(200)
      ).body,
    );
    expect(quarantined.quarantine).toMatchObject({
      reason: 'Supplier record was forged',
      quarantinedBy: { you: true },
    });
    expect(quarantined.withheld).toBe(true);
    const again = await alice.post(
      `/v1/knowledge/${source.id}/quarantine`,
      { reason: 'Again' },
      ifm(source.version),
    );
    expect([again.status, again.body.code]).toEqual([409, 'knowledge_quarantined']);

    const e = await waitForRun(alice, tenant, ids.runE!, ended, 60_000);
    const c = await waitForRun(alice, tenant, ids.runC!, ended, 60_000);
    // Exposed branch: refused at its next effect; the call authorized before the quarantine kept
    // its receipt; nothing after it ran.
    expect(e.state).toBe('failed');
    const [er] = await q<{ failure_reason: string }>(
      'SELECT failure_reason FROM agent_runs WHERE id = $1',
      [ids.runE],
    );
    expect(er!.failure_reason).toMatch(/knowledge_quarantined/);
    expect(await count(ids.runE!, 'MODEL_REQUESTED')).toBe(2);
    expect(await count(ids.runE!, 'MODEL_COMPLETED')).toBe(2);
    expect(
      await q(
        `SELECT payload->>'tool' AS tool FROM run_events WHERE run_id = $1 AND type = 'TOOL_SUCCEEDED'`,
        [ids.runE],
      ),
    ).toEqual([{ tool: 'knowledge_search' }]);
    // Clean branch: its fresh retrieval excluded the source and the derivative; it finished.
    expect(c.state).toBe('succeeded');
    expect(await received(ids.runC!)).toEqual([clean.id]);

    // Fresh retrieval by people excludes them too.
    const found = (
      await alice.get(`/v1/companies/${p.company}/knowledge/search?q=zorbatag`, h).expect(200)
    ).body as { items: { id: string }[] };
    const foundIds = found.items.map((i) => i.id);
    expect(foundIds).toContain(clean.id);
    expect(foundIds).toContain(memo.id);
    for (const gone of [source.id, summary.id, secret]) expect(foundIds).not.toContain(gone);
    // The versions themselves stay readable and say they are withheld.
    expect((await view(summary.id)).withheld).toBe(true);
    expect((await view(clean.id)).withheld).toBe(false);

    // The visible impact: derivatives and every exposed run, E marked as stopped.
    const after = await view(source.id);
    expect(after.exposedRunTotal).toBe(3);
    const exposed = Object.fromEntries(after.exposedRuns.map((r) => [r.runId, r]));
    expect(Object.keys(exposed).sort()).toEqual([ids.runA, ids.runB, ids.runE].sort());
    expect(exposed[ids.runE!]).toMatchObject({
      state: 'failed',
      stoppedByQuarantine: true,
      receivedItemIds: [summary.id],
    });
    expect(exposed[ids.runA!]!.stoppedByQuarantine).toBe(false);
  }, 180_000);

  it('replay and audit keep the old receipts; nothing is deleted or rewritten', async () => {
    const run = (await alice.get(`/v1/agent-runs/${ids.runA}/knowledge-received`, h).expect(200))
      .body;
    expect(JSON.stringify(run)).toContain(source.id);
    expect(await received(ids.runA!)).toEqual([source.id, clean.id].sort());
    const item = (await alice.get(`/v1/knowledge/${source.id}/receipts`, h).expect(200)).body as {
      items: { runId: string }[];
    };
    expect(item.items.map((i) => i.runId)).toEqual(expect.arrayContaining([ids.runA, ids.runB]));
    await expect(
      db.su.query('DELETE FROM knowledge_receipts WHERE run_id = $1', [ids.runA]),
    ).rejects.toThrow();
    await expect(
      db.su.query(`UPDATE knowledge_quarantines SET reason = 'edited'`),
    ).rejects.toThrow();
    await expect(db.su.query('DELETE FROM knowledge_derivations')).rejects.toThrow();
    expect(
      await q(
        `SELECT action FROM audit_events WHERE action IN ('knowledge.quarantined','knowledge.reflection_promoted') ORDER BY created_at`,
      ),
    ).toEqual([
      { action: 'knowledge.reflection_promoted' },
      { action: 'knowledge.reflection_promoted' },
      { action: 'knowledge.quarantined' },
    ]);
  });

  it('a proposal citing quarantined knowledge cannot be promoted', async () => {
    const cur = ReflectionProposal.parse(
      (
        await alice
          .get(`/v1/companies/${p.company}/reflection-proposals?state=proposed`, h)
          .expect(200)
      ).body.items.find((i: { id: string }) => i.id === pending.id),
    );
    expect(cur.citations.find((c) => c.knowledgeId === source.id)?.withheld).toBe(true);
    const r = await decide(cur, { decision: 'promote' });
    expect([r.status, r.body.code]).toEqual([409, 'knowledge_quarantined']);
    const still = ReflectionProposalList.parse(
      (
        await alice
          .get(`/v1/companies/${p.company}/reflection-proposals?state=proposed`, h)
          .expect(200)
      ).body,
    );
    expect(still.items.map((i) => i.id)).toContain(pending.id);
    await alice.get(`/v1/companies/${p.company}/reflection-proposals?state=nope`, h).expect(400);
  });

  it('restricted ids, titles and counts stay hidden from people who cannot read them', async () => {
    const owner = await view(source.id, alice);
    const member = await view(source.id, dave);
    const auditor = await view(source.id, carol);
    expect(owner.derived.map((d) => d.id)).toContain(secret);
    for (const v of [member, auditor]) {
      expect(v.derived.map((d) => d.id)).toEqual([summary.id]);
      expect(JSON.stringify(v)).not.toContain(secret);
      expect(JSON.stringify(v)).not.toContain('Confidential owl brief');
      expect(v.quarantinePermitted).toBe(false);
    }
    expect(owner.quarantinePermitted).toBe(true);
    // A quarantined restricted version: invisible to members and auditors, with its quarantine.
    const memoView = KnowledgeQuarantineView.parse(
      (
        await alice
          .post(`/v1/knowledge/${memo.id}/quarantine`, { reason: 'Leaked' }, ifm(memo.version))
          .expect(200)
      ).body,
    );
    expect(memoView.quarantine?.reason).toBe('Leaked');
    await dave.get(`/v1/knowledge/${memo.id}/quarantine`, h).expect(404);
    await carol.get(`/v1/knowledge/${memo.id}/quarantine`, h).expect(404);
    const list = async (who: ApiClient) =>
      KnowledgeQuarantineList.parse(
        (await who.get(`/v1/companies/${p.company}/knowledge-quarantines`, h).expect(200)).body,
      ).items.map((i) => i.knowledgeId);
    expect((await list(alice)).sort()).toEqual([source.id, memo.id].sort());
    expect(await list(dave)).toEqual([source.id]);
    expect(await list(carol)).toEqual([source.id]);
    // Restricted proposals are owner/admin-only.
    const proposals = async (who: ApiClient) =>
      ReflectionProposalList.parse(
        (await who.get(`/v1/companies/${p.company}/reflection-proposals`, h).expect(200)).body,
      ).items.map((i) => i.title);
    expect(await proposals(alice)).toContain('Confidential owl brief');
    expect(await proposals(dave)).not.toContain('Confidential owl brief');
    // The worker role has no privilege on quarantines, edges or proposals.
    const w = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await w.connect();
    try {
      for (const t of [
        'knowledge_quarantines',
        'knowledge_derivations',
        'knowledge_reflection_proposals',
      ])
        await expect(w.query(`SELECT 1 FROM ${t}`), t).rejects.toThrow(/permission denied/);
    } finally {
      await w.end();
    }
  });
});
