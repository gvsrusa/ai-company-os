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
 * ADR-0183: the run finder's "Stopped because: Repeated workspace read" (`cause=repeatedRead`
 * on `GET /v1/tenants/:tenantId/run-search`). A failed run is classified from its terminal
 * event's structured `repeatedRead` object (ADR-0169 consecutive reads, ADR-0177 alternating
 * pages); the cited read sequences are validated, bounded and resolved to inspector places in
 * that run. The cause filter applies before the keyset; the cursor is bound to it and the tenant.
 * Runs and events are arranged as stored rows (superuser); every read is a real Keycloak user
 * under RLS.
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
const TITLE = 'Reread the export module';

type Page = ReturnType<typeof SearchPage.parse>;
const { find, ok } = runFinder(
  () => native.publicUrl,
  () => tenant,
);
const idsOf = (page: Page) => page.items.map((i) => i.id);
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2, costMicros: 0 };

const OUTCOME = { failed: 'failed', cancelled: 'cancelled' };
async function run(
  taskId: string,
  state: 'failed' | 'cancelled',
  ago: number,
  o: { tenant?: string; company?: string; project?: string; agent?: string; by?: string } = {},
) {
  return (
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, brief_snapshot, instructions_snapshot, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,
               $9,$10,agent_run_brief($4),NULL,
               now() - make_interval(mins => $11 + 2), now() - make_interval(mins => $11 + 1),
               now() - make_interval(mins => $11))
       RETURNING id`,
        [
          o.tenant ?? tenant,
          o.company ?? p.company,
          o.project ?? p.commerceProject,
          taskId,
          o.agent ?? agentId,
          `sha256:${'a'.repeat(64)}`,
          `wf-${randomUUID()}`,
          o.by ?? me,
          state,
          OUTCOME[state],
          ago,
        ],
      )
    ).rows[0]?.id ?? ''
  );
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
const read = (runId: string, seq: number, path: string, t = tenant, company = p.company) =>
  event(runId, seq, 'TOOL_SUCCEEDED', { tool: 'workspace_read', path }, t, company);

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRuntimeApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'stop-read');
  bobTenant = await createTenant(bob, 'stop-read-other');
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  me = (await alice.get('/v1/me').expect(200)).body.id as string;
  p = await seedPortfolio(alice, tenant);
  agentId =
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'devi','Devi','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
        [tenant, p.company, `sha256:${'a'.repeat(64)}`, me],
      )
    ).rows[0]?.id ?? '';
  const task = async (project = p.commerceProject) =>
    Task.parse(
      (
        await alice
          .post(`/v1/projects/${project}/tasks`, { title: TITLE }, { 'X-Tenant-Id': tenant })
          .expect(201)
      ).body,
    ).id;

  // ADR-0169: three consecutive reads of one unchanged page.
  runs.consecutive = await run(await task(), 'failed', 10);
  await event(runs.consecutive, 0, 'RUN_STARTED', {});
  await read(runs.consecutive, 2, 'src/export.ts');
  await read(runs.consecutive, 4, 'src/export.ts');
  await read(runs.consecutive, 6, 'src/export.ts');
  await event(runs.consecutive, 7, 'RUN_FAILED', {
    outcome: 'failed',
    reason:
      'repeated_workspace_read: the agent repeated the same workspace_read. Nothing was published.',
    repeatedRead: { tool: 'workspace_read', path: 'src/export.ts', seqs: [2, 4, 6] },
    usage,
  });

  // ADR-0177: two pages read alternately, in another project; the cited reads sit on the first
  // inspector page while 510 later events push the terminal event to the second page.
  runs.cycle = await run(await task(p.analyticsProject), 'failed', 11, {
    project: p.analyticsProject,
  });
  await event(runs.cycle, 0, 'RUN_STARTED', {});
  for (const [seq, path] of [
    [1, 'src/a.ts'],
    [2, 'src/b.ts'],
    [3, 'src/a.ts'],
    [4, 'src/b.ts'],
  ] as const)
    await read(runs.cycle, seq, path);
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT $1, $2, $3, g, 'MODEL_COMPLETED', '{}'::jsonb FROM generate_series(10, 519) g`,
    [tenant, p.company, runs.cycle],
  );
  await event(runs.cycle, 600, 'RUN_FAILED', {
    outcome: 'failed',
    reason: 'repeated_workspace_read: the agent alternated between two pages.',
    // A sequence the run never recorded stays cited without a place.
    repeatedRead: { tool: 'workspace_read', path: 'src/a.ts', seqs: [1, 2, 3, 4, 700] },
    usage,
  });

  // Cancelled after earlier repeated reads (and even the field on its terminal event): the
  // cancellation won, so it has no failure cause.
  runs.cancelled = await run(await task(), 'cancelled', 12);
  await read(runs.cancelled, 1, 'src/export.ts');
  await read(runs.cancelled, 2, 'src/export.ts');
  await event(runs.cancelled, 3, 'RUN_CANCELLED', {
    outcome: 'cancelled',
    reason: 'cancelled by a person',
    repeatedRead: { tool: 'workspace_read', path: 'src/export.ts', seqs: [1, 2] },
    usage,
  });
  // A failed run whose earlier events read repeatedly but whose terminal event records a token
  // limit: classified by the terminal event only.
  runs.tokens = await run(await task(), 'failed', 13);
  await read(runs.tokens, 1, 'src/export.ts');
  await read(runs.tokens, 2, 'src/export.ts');
  await event(runs.tokens, 3, 'BUDGET_EXHAUSTED', { outcome: 'budget_exhausted', tokenLimit: 1 });

  // Malformed: the field is a string (not structured) → unavailable.
  runs.stringField = await run(await task(), 'failed', 14);
  await event(runs.stringField, 0, 'RUN_FAILED', { outcome: 'failed', repeatedRead: 'yes' });
  // Malformed citations: only in-range distinct integer sequences survive; path not a string.
  runs.badSeqs = await run(await task(), 'failed', 15);
  await read(runs.badSeqs, 2, 'src/x.ts');
  await event(runs.badSeqs, 3, 'RUN_FAILED', {
    outcome: 'failed',
    repeatedRead: { tool: 'workspace_read', path: 42, seqs: [-1, 1.5, '2', 1e12, 2, 2, null] },
  });
  // Seqs not an array.
  runs.noSeqs = await run(await task(), 'failed', 16);
  await event(runs.noSeqs, 0, 'RUN_FAILED', {
    outcome: 'failed',
    repeatedRead: { path: 'src/y.ts', seqs: 'all' },
  });
  // Many cited reads: bounded to the finder's maximum.
  runs.many = await run(await task(), 'failed', 17);
  await db.su.query(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
     SELECT $1, $2, $3, g, 'TOOL_SUCCEEDED', '{"tool":"workspace_read","path":"src/z.ts"}'::jsonb
       FROM generate_series(0, 29) g`,
    [tenant, p.company, runs.many],
  );
  await event(runs.many, 30, 'RUN_FAILED', {
    outcome: 'failed',
    repeatedRead: {
      tool: 'workspace_read',
      path: 'src/z.ts',
      seqs: Array.from({ length: 30 }, (_, i) => i),
    },
  });
  // Legacy: a free-text reason only, from before the structured field.
  runs.legacy = await run(await task(), 'failed', 18);
  await event(runs.legacy, 0, 'RUN_FAILED', {
    outcome: 'failed',
    reason: 'repeated_workspace_read: the agent repeated the same workspace_read.',
  });

  // Another tenant: a repeated-read failure with the same title.
  const bp = await seedPortfolio(bob, bobTenant);
  const bme = (await bob.get('/v1/me').expect(200)).body.id as string;
  const bAgent =
    (
      await db.su.query<{ id: string }>(
        `INSERT INTO agents (tenant_id, company_id, slug, name, role_title, instructions, instructions_digest, model_routes, created_by)
       VALUES ($1,$2,'other','Other','Eng','x',$3,ARRAY['test:scripted'],$4) RETURNING id`,
        [bobTenant, bp.company, `sha256:${'a'.repeat(64)}`, bme],
      )
    ).rows[0]?.id ?? '';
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
  const bo = {
    tenant: bobTenant,
    company: bp.company,
    project: bp.commerceProject,
    agent: bAgent,
    by: bme,
  };
  for (const k of ['bob', 'bob2']) {
    const id = await run(bTask, 'failed', k === 'bob' ? 5 : 6, bo);
    runs[k] = id;
    await read(id, 1, 'src/b.ts', bobTenant, bp.company);
    await event(
      id,
      2,
      'RUN_FAILED',
      { outcome: 'failed', repeatedRead: { tool: 'workspace_read', path: 'src/b.ts', seqs: [1] } },
      bobTenant,
      bp.company,
    );
  }
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('run finder: Stopped because repeated workspace read (ADR-0183)', () => {
  it('finds consecutive reads and alternating pages across projects, and nothing else', async () => {
    expect(idsOf(await ok(alice, { cause: 'repeatedRead' }))).toEqual([
      runs.consecutive,
      runs.cycle,
      runs.badSeqs,
      runs.noSeqs,
      runs.many,
    ]);
    // The auditor reads the same; the project filter keeps to one project.
    expect(idsOf(await ok(carol, { cause: 'repeatedRead', q: TITLE }))).toHaveLength(5);
    expect(
      idsOf(await ok(alice, { cause: 'repeatedRead', projectId: p.analyticsProject })),
    ).toEqual([runs.cycle]);
    expect(idsOf(await ok(alice, { cause: 'repeatedRead', state: 'cancelled' }))).toEqual([]);
    // The cancelled run with earlier repeated reads has no cause; the token-limit run is classified
    // by its terminal event; a string field and a free-text reason are unavailable.
    const all = await ok(alice, { q: TITLE });
    expect(all.items.find((i) => i.id === runs.cancelled)?.run?.stoppedBecause).toBeUndefined();
    expect(all.items.find((i) => i.id === runs.tokens)?.run?.stoppedBecause?.cause).toBe(
      'tokenLimit',
    );
    expect(idsOf(await ok(alice, { cause: 'unavailable' }))).toEqual([
      runs.stringField,
      runs.legacy,
    ]);
  });

  it('links the terminal event and each cited read where the inspector shows it', async () => {
    const items = (await ok(alice, { cause: 'repeatedRead' })).items;
    const of = (id: string | undefined) => items.find((i) => i.id === id)?.run?.stoppedBecause;
    expect(of(runs.consecutive)).toEqual({
      cause: 'repeatedRead',
      terminal: { seq: 7, position: 5, pageAfter: -1 },
      refusal: null,
      read: {
        path: 'src/export.ts',
        cited: [
          { seq: 2, place: { seq: 2, position: 2, pageAfter: -1 } },
          { seq: 4, place: { seq: 4, position: 3, pageAfter: -1 } },
          { seq: 6, place: { seq: 6, position: 4, pageAfter: -1 } },
        ],
      },
    });
    // Cited reads on the first (older) page, the terminal event on the second (after the first
    // page's last event, 504).
    expect(of(runs.cycle)).toEqual({
      cause: 'repeatedRead',
      terminal: { seq: 600, position: 516, pageAfter: 504 },
      refusal: null,
      read: {
        path: 'src/a.ts',
        cited: [
          { seq: 1, place: { seq: 1, position: 2, pageAfter: -1 } },
          { seq: 2, place: { seq: 2, position: 3, pageAfter: -1 } },
          { seq: 3, place: { seq: 3, position: 4, pageAfter: -1 } },
          { seq: 4, place: { seq: 4, position: 5, pageAfter: -1 } },
          { seq: 700, place: null },
        ],
      },
    });
    expect(of(runs.badSeqs)).toEqual({
      cause: 'repeatedRead',
      terminal: { seq: 3, position: 2, pageAfter: -1 },
      refusal: null,
      read: { path: null, cited: [{ seq: 2, place: { seq: 2, position: 1, pageAfter: -1 } }] },
    });
    expect(of(runs.noSeqs)?.read).toEqual({ path: 'src/y.ts', cited: [] });
    const many = of(runs.many)?.read?.cited ?? [];
    expect(many.map((c) => c.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(many.every((c) => c.place !== null)).toBe(true);
    // Another cause carries no read.
    const [tok] = (await ok(alice, { cause: 'tokenLimit' })).items;
    expect(tok?.run?.stoppedBecause?.read).toBeNull();
  });

  it('applies the cause before paging and refuses a cursor after the cause or tenant changes', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const page: Page = await ok(alice, {
        cause: 'repeatedRead',
        limit: '2',
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...idsOf(page));
      cursor = page.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(seen).toEqual([runs.consecutive, runs.cycle, runs.badSeqs, runs.noSeqs, runs.many]);
    expect(first).not.toBeNull();
    const reuse = (c: ApiClient, q: Record<string, string>, t = tenant) =>
      find(c, { limit: '2', cursor: first ?? '', ...q }, t);
    expect((await reuse(alice, { cause: 'repeatedRefusal' }).expect(400)).body.code).toBe(
      'invalid_cursor',
    );
    expect((await reuse(alice, { state: 'failed' }).expect(400)).body.code).toBe('invalid_cursor');
    expect((await reuse(alice, { cause: 'repeatedRead' })).status).toBe(200);
    // Another tenant (and its owner) cannot continue it.
    expect((await reuse(bob, { cause: 'repeatedRead' }, bobTenant).expect(400)).body.code).toBe(
      'invalid_cursor',
    );
  });

  it('keeps to the reader’s tenant', async () => {
    expect(idsOf(await ok(bob, { cause: 'repeatedRead' }, bobTenant))).toEqual([
      runs.bob,
      runs.bob2,
    ]);
    expect(idsOf(await ok(alice, { cause: 'repeatedRead' }))).not.toContain(runs.bob);
    const cross = await find(bob, { cause: 'repeatedRead' }, tenant);
    expect([403, 404]).toContain(cross.status);
    expect(cross.body.items).toBeUndefined();
  });

  it('searching makes no workflow or provider call', async () => {
    const wf = api.temporal.workflow;
    const spies = [vi.spyOn(wf, 'start'), vi.spyOn(wf, 'getHandle'), vi.spyOn(globalThis, 'fetch')];
    try {
      await ok(alice, { cause: 'repeatedRead' });
      await ok(alice, { q: TITLE, cause: 'repeatedRead', limit: '1' });
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
