import { runFinder } from '../support/run-finder.js';
import { startNative, stopNative, startRustApi, type RustTestApi } from '../support/native-api.js';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SearchPage } from '@aicos/contracts';
import { InvitationCreated, Task } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0168: the run finder's "Final test result" filter (`testResult` on
 * `GET /v1/tenants/:tenantId/run-search`). A run's final result is the structured outcome of its
 * latest pre-publication verification by event sequence (`none` without one), independent of the
 * run's state; ordinary `run_tests` calls never count. The filter applies with text, state, cause
 * and project before the keyset, and binds the cursor. Each result carries the report's
 * inspector place and the tested revision. Runs and events are arranged as stored rows
 * (superuser); every read is a real Keycloak user under RLS.
 */
/** The value, or a test failure naming what was missing (no non-null assertions). */
function must<T>(v: T | null | undefined, what = 'value'): T {
  if (v === null || v === undefined) throw new Error(`missing ${what}`);
  return v;
}
let db: TestDatabase;
let native: Awaited<ReturnType<typeof startNative>>;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor (run.read)
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let me = '';
let agentId = '';
const runs: Record<string, string> = {};
const tiedFailed: string[] = [];
const TITLE = 'Verify ledger export';
const REV = (c: string) => c.repeat(40);

type Page = ReturnType<typeof SearchPage.parse>;
const { find, ok } = runFinder(
  () => native.publicUrl,
  () => tenant,
);
const idsOf = (page: Page) => page.items.map((i) => i.id);

const OUTCOME = { failed: 'failed', cancelled: 'cancelled', succeeded: 'completed_unverified' };
async function run(state: 'failed' | 'cancelled' | 'succeeded', ago: number, project?: string) {
  const taskId = Task.parse(
    (
      await alice
        .post(
          `/v1/projects/${project ?? p.commerceProject}/tasks`,
          { title: TITLE },
          { 'X-Tenant-Id': tenant },
        )
        .expect(201)
    ).body,
  ).id;
  return (
    await db.su.query<{ id: string }>(
      `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version, instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits, effective_tools, initiated_by, state, outcome, brief_snapshot, instructions_snapshot, created_at, started_at, ended_at)
       VALUES ($1,$2,$3,$4,$5,1,$6,'test','scripted','x',$7,
               '{"maxSteps":5,"maxToolCalls":5,"maxTotalTokens":1000,"maxDurationSeconds":60}','{}',$8,
               $9,$10,agent_run_brief($4),NULL,
               timestamptz '2026-11-20 10:00:00+00' - make_interval(mins => $11 + 2),
               timestamptz '2026-11-20 10:00:00+00' - make_interval(mins => $11 + 1),
               timestamptz '2026-11-20 10:00:00+00' - make_interval(mins => $11))
       RETURNING id`,
      [
        tenant,
        p.company,
        project ?? p.commerceProject,
        taskId,
        agentId,
        `sha256:${'a'.repeat(64)}`,
        `wf-${randomUUID()}`,
        me,
        state,
        OUTCOME[state],
        ago,
      ],
    )
  ).rows[0]?.id as string;
}
/** Events of one run, all at the same instant (so only the sequence can order them). */
async function events(runId: string, list: [number, string, Record<string, unknown>][]) {
  for (const [seq, type, payload] of list)
    await db.su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
       VALUES ($1,$2,$3,$4,$5,$6, timestamptz '2026-11-20 09:00:00+00')`,
      [tenant, p.company, runId, seq, type, JSON.stringify(payload)],
    );
}
const report = (outcome: string, passed = outcome === 'passed') => ({
  runner: 'node',
  profileVersion: 1,
  command: 'npm test',
  image: 'node:22',
  outcome,
  tests: 3,
  failed: passed ? 0 : 1,
  passed,
  exitCode: passed ? 0 : 1,
  timedOut: false,
  logSha256: null,
});
const verification = (outcome: string, revision: string, extra: Record<string, unknown> = {}) => ({
  purpose: 'pre-publish verification',
  exitCode: outcome === 'passed' ? 0 : 1,
  timedOut: false,
  artifactId: randomUUID(),
  report: report(outcome),
  revision,
  verifiedIn: 'clean_copy',
  ...extra,
});

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'test-result');
  bobTenant = await createTenant(bob, 'test-result-other');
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
  ).rows[0]?.id as string;

  // A failed first check, then a passing re-check after the offered repair (same instant).
  runs.repaired = await run('succeeded', 10);
  await events(runs.repaired, [
    [0, 'RUN_STARTED', {}],
    [3, 'SANDBOX_EXECUTED', verification('failed', REV('a'), { repair: 'offered' })],
    [4, 'TEST_REPAIR_REQUESTED', { revision: REV('a'), report: report('failed') }],
    [8, 'SANDBOX_EXECUTED', verification('passed', REV('b'), { repair: 'after_repair' })],
    [9, 'RUN_COMPLETED', { outcome: 'completed_unverified' }],
  ]);
  // A successful workflow that published a draft after a failed verification.
  runs.draft = await run('succeeded', 11);
  await events(runs.draft, [
    [0, 'RUN_STARTED', {}],
    [5, 'SANDBOX_EXECUTED', verification('failed', REV('c'))],
    [6, 'RUN_COMPLETED', { outcome: 'completed_unverified', pullRequest: { draft: true } }],
  ]);
  // Only an exploratory test call during the run (a passing one), never a verification.
  runs.exploratory = await run('succeeded', 12);
  await events(runs.exploratory, [
    [0, 'RUN_STARTED', {}],
    [2, 'TOOL_SUCCEEDED', { tool: 'run_tests', outcome: 'passed', exitCode: 0 }],
    [3, 'SANDBOX_EXECUTED', { purpose: 'run_tests', report: report('passed') }],
    [4, 'RUN_COMPLETED', { outcome: 'completed_unverified' }],
  ]);
  // Missing dependencies, in a failed run (its stop cause is separate).
  runs.deps = await run('failed', 13);
  await events(runs.deps, [
    [0, 'RUN_STARTED', {}],
    [2, 'SANDBOX_EXECUTED', verification('missing_dependencies', REV('d'))],
    [3, 'RUN_FAILED', { outcome: 'failed', reason: 'stopped' }],
  ]);
  // An unrecognised recorded outcome reads as an unreadable report, not as no verification.
  runs.odd = await run('succeeded', 14);
  await events(runs.odd, [[1, 'SANDBOX_EXECUTED', verification('exploded', REV('e'))]]);
  // Five failed verifications in another project at one identical time: only the id orders them.
  for (let i = 0; i < 5; i += 1) {
    const id = await run('succeeded', 30, p.analyticsProject);
    await events(id, [[1, 'SANDBOX_EXECUTED', verification('failed', REV('f'))]]);
    tiedFailed.push(id);
  }
  // A failed verification far past the first page of everything recorded in that project.
  for (let i = 0; i < 6; i += 1) await run('succeeded', 40 + i, p.analyticsProject);
  runs.late = await run('cancelled', 90, p.analyticsProject);
  await events(runs.late, [[1, 'SANDBOX_EXECUTED', verification('failed', REV('9'))]]);
}, 180_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('Final test result (ADR-0168)', () => {
  it('reads the latest verification by sequence: a repaired run is passed only', async () => {
    const passed = await ok(alice, { testResult: 'passed', projectId: p.commerceProject });
    expect(idsOf(passed)).toEqual([runs.repaired]);
    const failed = await ok(alice, { testResult: 'failed', projectId: p.commerceProject });
    expect(idsOf(failed)).not.toContain(runs.repaired);
    const r = must(passed.items[0]?.run);
    expect(r.finalTest).toEqual({
      result: 'passed',
      report: { seq: 8, position: 4, pageAfter: -1 },
      revision: REV('b'),
    });
  });

  it('is independent of the run state: a published draft after failed verification is failed', async () => {
    const failed = await ok(alice, { testResult: 'failed', projectId: p.commerceProject });
    expect(idsOf(failed)).toEqual([runs.draft]);
    expect(failed.items[0]?.run).toMatchObject({
      state: 'succeeded',
      finalTest: { result: 'failed', report: { seq: 5 }, revision: REV('c') },
    });
    // Combined with state and cause before paging.
    expect(
      idsOf(
        await ok(alice, { testResult: 'failed', state: 'failed', projectId: p.commerceProject }),
      ),
    ).toEqual([]);
    expect(
      idsOf(await ok(alice, { testResult: 'missing_dependencies', cause: 'unavailable' })),
    ).toEqual([runs.deps]);
    expect(idsOf(await ok(alice, { testResult: 'unreadable_report' }))).toEqual([runs.odd]);
  });

  it('an exploratory test call is no verification: the run reads no recorded verification', async () => {
    const none = await ok(alice, { testResult: 'none', projectId: p.commerceProject });
    expect(idsOf(none)).toEqual([runs.exploratory]);
    expect(none.items[0]?.run?.finalTest).toEqual({ result: 'none', report: null, revision: null });
    // Text search carries the final result on every run, filtered or not.
    const all = await ok(alice, { q: TITLE, projectId: p.commerceProject, limit: '25' });
    expect(Object.fromEntries(all.items.map((i) => [i.id, i.run?.finalTest?.result]))).toEqual({
      [runs.repaired]: 'passed',
      [runs.draft]: 'failed',
      [runs.exploratory]: 'none',
      [runs.deps]: 'missing_dependencies',
      [runs.odd]: 'unreadable_report',
    });
  });

  it('filters before paging: equal timestamps page by id and a match beyond page one is found', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const page = await ok(alice, {
        testResult: 'failed',
        projectId: p.analyticsProject,
        limit: '2',
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...idsOf(page));
      cursor = page.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(seen).toEqual([...[...tiedFailed].sort().reverse(), runs.late]);
    // Without the filter the late match is far past the first page.
    const plain = await ok(alice, { q: TITLE, projectId: p.analyticsProject, limit: '5' });
    expect(plain.nextCursor).not.toBeNull();
    expect(idsOf(plain)).not.toContain(runs.late);
    // The cursor is bound to the result: another result, or none, refuses it.
    const reuse = (q: Record<string, string>) =>
      find(alice, { projectId: p.analyticsProject, limit: '2', cursor: first ?? '', ...q });
    expect((await reuse({ testResult: 'passed' }).expect(400)).body.code).toBe('invalid_cursor');
    expect((await reuse({ testResult: 'none' }).expect(400)).body.code).toBe('invalid_cursor');
    expect((await reuse({ state: 'succeeded' }).expect(400)).body.code).toBe('invalid_cursor');
    // Another reader cannot replay it either.
    const other = await find(carol, {
      testResult: 'failed',
      projectId: p.analyticsProject,
      limit: '2',
      cursor: first ?? '',
    }).expect(400);
    expect(other.body.code).toBe('invalid_cursor');
  });

  it('validates the result, accepts it alone and keeps to the reader’s tenant', async () => {
    expect((await find(alice, { testResult: 'flaky' }).expect(400)).body.code).toBe(
      'validation_failed',
    );
    // An auditor (run.read) finds the same runs.
    expect(idsOf(await ok(carol, { testResult: 'passed' }))).toEqual([runs.repaired]);
    const cross = await find(bob, { testResult: 'failed' });
    expect([403, 404]).toContain(cross.status);
    expect(cross.body.items).toBeUndefined();
    // Bob's own tenant has no runs: none of alice's leak into it.
    expect(idsOf(await ok(bob, { testResult: 'failed' }, bobTenant))).toEqual([]);
  });
});
