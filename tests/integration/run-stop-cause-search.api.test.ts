import { startRuntimeApi, type RuntimeApi } from '../support/runtime-api.js';
import { runFinder } from '../support/run-finder.js';
import { startNative, stopNative } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { SearchPage } from '@aicos/contracts';
import { InvitationCreated, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0162: the run finder's "Stopped because" filter (`cause` on
 * `GET /v1/tenants/:tenantId/run-search`). A failed run is classified from its terminal event's
 * structured fields (incompleteAnswer, repeatedRefusal, tokenLimit, jobTooLarge), otherwise
 * `unavailable`; other states have no cause. The filter applies with text, state and project
 * before the keyset; the cursor is bound to it. Results carry the terminal event's inspector
 * place and, for a repeated refusal, the cited calls. Runs and events are arranged as stored rows
 * (superuser); every read is a real Keycloak user under RLS.
 */
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RuntimeApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor (run.read)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let me = '';
let agentId = '';
const runs: Record<string, string> = {};
const tied: string[] = [];
const TITLE = 'Repair invoice export';

type Page = ReturnType<typeof SearchPage.parse>;
const { find, ok } = runFinder(
  () => native.publicUrl,
  () => tenant,
);
const idsOf = (page: Page) => page.items.map((i) => i.id);

const task = async (project: string, title: string) =>
  Task.parse(
    (
      await alice
        .post(`/v1/projects/${project}/tasks`, { title }, { 'X-Tenant-Id': tenant })
        .expect(201)
    ).body,
  ).id;

const OUTCOME = { failed: 'failed', cancelled: 'cancelled', succeeded: 'completed_unverified' };
async function run(
  taskId: string,
  state: 'failed' | 'cancelled' | 'succeeded',
  ago: number,
  opts: { tenant?: string; company?: string; project?: string; agent?: string; by?: string } = {},
) {
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, brief_snapshot, instructions_snapshot, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,
               $9,$10,agent_run_brief($4),NULL,
               now() - make_interval(mins => $11 + 2), now() - make_interval(mins => $11 + 1),
               now() - make_interval(mins => $11))
       RETURNING id`,
      [
        opts.tenant ?? tenant,
        opts.company ?? p.company,
        opts.project ?? p.commerceProject,
        taskId,
        opts.agent ?? agentId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        opts.by ?? me,
        state,
        OUTCOME[state],
        ago,
      ],
    )
  ).rows[0]!.id;
}
async function event(
  runId: string,
  seq: number,
  type: string,
  payload: Record<string, unknown>,
  t = tenant,
  company = p.company,
) {
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,$4,$5,$6)`,
    [t, company, runId, seq, type, JSON.stringify(payload)],
  );
}
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, costMicros: 0 };

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRuntimeApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'stop-cause');
  bobTenant = await createTenant(bob, 'stop-cause-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  me = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  agentId = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [tenant, p.company, `sha256:${'a'.repeat(64)}`, me],
    )
  ).rows[0]!.id;

  // Identically titled tasks (one per run) that stop for different reasons.
  const t = async () => task(p.commerceProject, TITLE);
  runs.incomplete = await run(await t(), 'failed', 10);
  await event(runs.incomplete, 0, 'RUN_STARTED', {});
  await event(runs.incomplete, 1, 'RUN_FAILED', {
    outcome: 'failed',
    reason: 'the answer was cut off',
    incompleteAnswer: 'truncated',
    finishReason: 'length',
    usage,
  });

  // A repeated refusal past one inspector page (500 events): its terminal event and the cited
  // calls are on the second page; one cited sequence was never recorded.
  runs.refusal = await run(await t(), 'failed', 11);
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT $1, $2, $3, g, 'MODEL_COMPLETED', '{}'::jsonb FROM generate_series(0, 509) g`,
    [tenant, p.company, runs.refusal],
  );
  await event(runs.refusal, 520, 'TOOL_FAILED', {
    tool: 'workspace_write',
    refusal: 'path_outside',
  });
  await event(runs.refusal, 523, 'TOOL_FAILED', {
    tool: 'workspace_write',
    refusal: 'path_outside',
  });
  await event(runs.refusal, 530, 'RUN_FAILED', {
    outcome: 'failed',
    reason: 'the same refusal repeated',
    repeatedRefusal: { tool: 'workspace_write', code: 'path_outside', seqs: [520, 523, 999] },
    usage,
  });

  runs.tokens = await run(await t(), 'failed', 12);
  await event(runs.tokens, 0, 'RUN_STARTED', {});
  await event(runs.tokens, 1, 'BUDGET_EXHAUSTED', {
    outcome: 'budget_exhausted',
    tokenLimit: 1000,
    tokensUsed: 1240,
    usage,
  });

  runs.tooLarge = await run(await t(), 'failed', 13);
  await event(runs.tooLarge, 0, 'RUN_STARTED', {});
  await event(runs.tooLarge, 1, 'RUN_FAILED', {
    outcome: 'failed',
    jobTooLarge: { bytes: 2_000_000, limitBytes: 1_048_576, messages: 40 },
    usage,
  });

  // Cancelled after earlier tool failures (and even a refusal field on its terminal event):
  // cancellation won, so it has no failure cause.
  runs.cancelled = await run(await t(), 'cancelled', 14);
  await event(runs.cancelled, 0, 'RUN_STARTED', {});
  await event(runs.cancelled, 1, 'TOOL_FAILED', {
    tool: 'workspace_write',
    refusal: 'path_outside',
  });
  await event(runs.cancelled, 2, 'TOOL_FAILED', {
    tool: 'workspace_write',
    refusal: 'path_outside',
  });
  await event(runs.cancelled, 3, 'RUN_CANCELLED', {
    outcome: 'cancelled',
    reason: 'cancelled by a person',
    repeatedRefusal: { tool: 'workspace_write', code: 'path_outside', seqs: [1, 2] },
    usage,
  });

  // A historical failure with only free text, and one that recorded no terminal event at all.
  runs.freeText = await run(await t(), 'failed', 15);
  await event(runs.freeText, 0, 'RUN_STARTED', {});
  await event(runs.freeText, 1, 'RUN_FAILED', {
    outcome: 'failed',
    reason: 'model answer incomplete (truncated)',
  });
  runs.noTerminal = await run(await t(), 'failed', 16);
  await event(runs.noTerminal, 0, 'RUN_STARTED', {});
  runs.succeeded = await run(await t(), 'succeeded', 17);
  await event(runs.succeeded, 0, 'RUN_COMPLETED', { outcome: 'completed_unverified', usage });

  // Seven token-limit failures ending at one instant: ties order by id.
  const tiedTask = await task(p.analyticsProject, 'Nightly rollup');
  for (let i = 0; i < 7; i++) {
    const id = await run(tiedTask, 'failed', 300, { project: p.analyticsProject });
    await event(id, 0, 'BUDGET_EXHAUSTED', { outcome: 'budget_exhausted', tokenLimit: 10 });
    tied.push(id);
  }
  await db.su.query(
    `UPDATE agent_runs SET ended_at = date_trunc('seconds', now()) - interval '300 minutes'
      WHERE id = ANY($1::uuid[])`,
    [tied],
  );

  // Another tenant: a failed run with a token-limit terminal event and the same title.
  const bp = await seedPortfolio(bob, bobTenant);
  const bme = (await bob.get('/v1/me').expect(200)).body.id as string;
  const bAgent = (
    await db.su.query<{ id: string }>(
      `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'other','Other','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
      [bobTenant, bp.company, `sha256:${'a'.repeat(64)}`, bme],
    )
  ).rows[0]!.id;
  const bTask = Task.parse(
    (
      await bob
        .post(
          `/v1/projects/${bp.commerceProject}/tasks`,
          { title: TITLE },
          { 'X-Tenant-Id': bobTenant },
        )
        .expect(201)
    ).body,
  ).id;
  runs.bob = await run(bTask, 'failed', 5, {
    tenant: bobTenant,
    company: bp.company,
    project: bp.commerceProject,
    agent: bAgent,
    by: bme,
  });
  await event(
    runs.bob,
    0,
    'BUDGET_EXHAUSTED',
    { outcome: 'budget_exhausted', tokenLimit: 5 },
    bobTenant,
    bp.company,
  );
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('run finder: Stopped because (ADR-0162)', () => {
  it('classifies identically titled failures exactly, each by its own terminal event', async () => {
    const pick = async (cause: string) => idsOf(await ok(alice, { q: TITLE, cause }));
    expect(await pick('incompleteAnswer')).toEqual([runs.incomplete]);
    expect(await pick('repeatedRefusal')).toEqual([runs.refusal]);
    expect(await pick('tokenLimit')).toEqual([runs.tokens]);
    expect(await pick('jobTooLarge')).toEqual([runs.tooLarge]);
    // Free text alone and no terminal event stay findable as cause unavailable.
    expect(await pick('unavailable')).toEqual([runs.freeText, runs.noTerminal]);
    // The cancelled run with earlier tool failures is under no cause.
    const all = await ok(alice, { q: TITLE });
    const cancelled = all.items.find((i) => i.id === runs.cancelled);
    expect(cancelled?.run?.stoppedBecause).toBeUndefined();
    expect(all.items.find((i) => i.id === runs.succeeded)?.run?.stoppedBecause).toBeUndefined();
    // Every failed result names its cause, also without the filter.
    expect(all.items.find((i) => i.id === runs.tokens)?.run?.stoppedBecause?.cause).toBe(
      'tokenLimit',
    );
  });

  it('links the terminal event and, for a repeated refusal, the cited calls in the inspector', async () => {
    const [r] = (await ok(alice, { cause: 'repeatedRefusal' })).items;
    expect(r?.id).toBe(runs.refusal);
    expect(r?.run?.stoppedBecause).toEqual({
      cause: 'repeatedRefusal',
      // 510 filler events, two refusals, then the terminal event: position 513, second page.
      terminal: { seq: 530, position: 513, pageAfter: 499 },
      refusal: {
        tool: 'workspace_write',
        code: 'path_outside',
        cited: [
          { seq: 520, place: { seq: 520, position: 511, pageAfter: 499 } },
          { seq: 523, place: { seq: 523, position: 512, pageAfter: 499 } },
          { seq: 999, place: null },
        ],
      },
      read: null,
    });
    const [inc] = (await ok(alice, { cause: 'incompleteAnswer' })).items;
    expect(inc?.run?.stoppedBecause).toEqual({
      cause: 'incompleteAnswer',
      terminal: { seq: 1, position: 2, pageAfter: -1 },
      refusal: null,
      read: null,
    });
    const none = (await ok(alice, { cause: 'unavailable', q: TITLE })).items.find(
      (i) => i.id === runs.noTerminal,
    );
    expect(none?.run?.stoppedBecause).toEqual({
      cause: 'unavailable',
      terminal: null,
      refusal: null,
      read: null,
    });
  });

  it('combines cause with state and project before paging; a state other than failed has none', async () => {
    expect(idsOf(await ok(alice, { cause: 'tokenLimit', state: 'failed' }))).toEqual([
      runs.tokens,
      ...[...tied].sort().reverse(),
    ]);
    expect(idsOf(await ok(alice, { cause: 'tokenLimit', state: 'cancelled' }))).toEqual([]);
    expect(idsOf(await ok(alice, { cause: 'tokenLimit', projectId: p.commerceProject }))).toEqual([
      runs.tokens,
    ]);
    // The auditor reads the same.
    expect(idsOf(await ok(carol, { cause: 'jobTooLarge' }))).toEqual([runs.tooLarge]);
  });

  it('pages stably across equal timestamps and refuses a cursor once the cause changes', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const page: Page = await ok(alice, {
        cause: 'tokenLimit',
        projectId: p.analyticsProject,
        limit: '2',
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...idsOf(page));
      cursor = page.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(seen).toEqual([...tied].sort().reverse());
    expect(first).not.toBeNull();
    const reuse = (q: Record<string, string>) =>
      find(alice, { projectId: p.analyticsProject, limit: '2', cursor: first ?? '', ...q });
    expect((await reuse({ cause: 'unavailable' }).expect(400)).body.code).toBe('invalid_cursor');
    expect((await reuse({ state: 'failed' }).expect(400)).body.code).toBe('invalid_cursor');
    // Another reader cannot continue it either.
    expect((await reuse({ cause: 'tokenLimit' })).status).toBe(200);
    const carolReuse = await find(carol, {
      projectId: p.analyticsProject,
      limit: '2',
      cause: 'tokenLimit',
      cursor: first ?? '',
    }).expect(400);
    expect(carolReuse.body.code).toBe('invalid_cursor');
  });

  it('validates the cause and accepts it alone', async () => {
    expect((await find(alice, { cause: 'tooSlow' }).expect(400)).body.code).toBe(
      'validation_failed',
    );
    expect((await ok(alice, { cause: 'jobTooLarge' })).items).toHaveLength(1);
  });

  it('keeps to the reader’s tenant', async () => {
    expect(idsOf(await ok(bob, { cause: 'tokenLimit' }, bobTenant))).toEqual([runs.bob]);
    expect(idsOf(await ok(alice, { cause: 'tokenLimit', q: TITLE }))).not.toContain(runs.bob);
    const cross = await find(bob, { cause: 'tokenLimit' }, tenant);
    expect([403, 404]).toContain(cross.status);
    expect(cross.body.items).toBeUndefined();
  });

  it('searching makes no workflow or provider call', async () => {
    const wf = api.temporal.workflow;
    const spies = [vi.spyOn(wf, 'start'), vi.spyOn(wf, 'getHandle'), vi.spyOn(globalThis, 'fetch')];
    try {
      await ok(alice, { cause: 'repeatedRefusal' });
      await ok(alice, { q: TITLE, cause: 'unavailable' });
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
