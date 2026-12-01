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
 * ADR-0184: the run finder's "Stopped because: Required repository change missing"
 * (`cause=repositoryChangeMissing`) and "Final tests withheld publication"
 * (`cause=publicationWithheld`) on `GET /v1/tenants/:tenantId/run-search`. A failed run is
 * classified from its terminal event's typed `{ seq }` citation only when that sequence is the
 * run's own deciding event (REPOSITORY_CHANGE_MISSING with no correction offered, or
 * PUBLICATION_WITHHELD) before the terminal event; malformed, mismatched or cross-run citations
 * and historical free-text reasons stay `unavailable`. The result links the deciding event and
 * shows the recorded base and path count, or the withheld test result and revision. The cause
 * applies before the keyset and binds the cursor. Runs and events are arranged as stored rows
 * (superuser); every read is a real Keycloak user under RLS. The workflow paths that record the
 * citation are covered in repository-change-required and publish-only-if-green.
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
const TITLE = 'Implement the export button';
const BASE = 'b'.repeat(40);
const REV = `sha256:${'c'.repeat(64)}`;

type Page = ReturnType<typeof SearchPage.parse>;
const { find, ok } = runFinder(
  () => native.publicUrl,
  () => tenant,
);
const idsOf = (page: Page) => page.items.map((i) => i.id);
const usage = { steps: 2, toolCalls: 1, promptTokens: 1, completionTokens: 1, costMicros: 0 };

const OUTCOME = { failed: 'failed', cancelled: 'cancelled', succeeded: 'completed_unverified' };
async function run(
  taskId: string,
  state: 'failed' | 'cancelled' | 'succeeded',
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
const missing = (
  runId: string,
  seq: number,
  m: { correction: 'offered' | 'none'; operations: number; paths: number; after?: boolean },
  t = tenant,
  company = p.company,
) =>
  event(
    runId,
    seq,
    'REPOSITORY_CHANGE_MISSING',
    {
      revision: REV,
      baseSha: BASE,
      operations: m.operations,
      paths: m.paths,
      correction: m.correction,
      ...(m.after ? { afterCorrection: true } : {}),
    },
    t,
    company,
  );
const report = (outcome: string) => ({ outcome, exitCode: 1, timedOut: outcome === 'timed_out' });
const verified = (runId: string, seq: number, outcome: string, extra = {}) =>
  event(runId, seq, 'SANDBOX_EXECUTED', {
    purpose: 'pre-publish verification',
    report: report(outcome),
    revision: REV,
    ...extra,
  });
const withheld = (runId: string, seq: number, outcome: string, extra = {}) =>
  event(runId, seq, 'PUBLICATION_WITHHELD', {
    revision: REV,
    report: report(outcome),
    ...extra,
  });
const failed = (runId: string, seq: number, payload: Record<string, unknown>) =>
  event(runId, seq, 'RUN_FAILED', { outcome: 'failed', usage, ...payload });

beforeAll(async () => {
  db = await createTestDatabase();
  native = await startNative(db.runtimeUrl);
  api = await startRuntimeApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'stop-publication');
  bobTenant = await createTenant(bob, 'stop-publication-other');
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
  const reason = (r: string) => ({ reason: r });

  // ADR-0179: empty, one correction, empty again: the second decision ended the run.
  runs.emptyTree = await run(await task(), 'failed', 10);
  await missing(runs.emptyTree, 4, { correction: 'offered', operations: 0, paths: 0 });
  await missing(runs.emptyTree, 9, { correction: 'none', operations: 0, paths: 0, after: true });
  await failed(runs.emptyTree, 10, {
    ...reason('repository_change_missing: ... again after its one correction.'),
    repositoryChangeMissing: { seq: 9 },
  });
  // A write reverted to the base bytes (another project).
  runs.reverted = await run(await task(p.analyticsProject), 'failed', 11, {
    project: p.analyticsProject,
  });
  await event(runs.reverted, 2, 'TOOL_SUCCEEDED', { tool: 'workspace_write', path: 'README.md' });
  await missing(runs.reverted, 5, { correction: 'none', operations: 2, paths: 1 });
  await failed(runs.reverted, 6, { repositoryChangeMissing: { seq: 5 } });
  // ADR-0169: a failed gated final test.
  runs.withheld = await run(await task(), 'failed', 12);
  await verified(runs.withheld, 4, 'failed', { publication: 'withheld' });
  await withheld(runs.withheld, 5, 'failed');
  await failed(runs.withheld, 6, { publicationWithheld: { seq: 5 } });
  // ADR-0122 + ADR-0169: a repair that ran out of allowance; the workspace was withheld.
  runs.exhausted = await run(await task(), 'failed', 13);
  await verified(runs.exhausted, 4, 'failed', { repair: 'offered' });
  await event(runs.exhausted, 5, 'TEST_REPAIR_REQUESTED', { revision: REV });
  await verified(runs.exhausted, 10, 'timed_out', { repair: 'after_repair' });
  await withheld(runs.exhausted, 11, 'timed_out', { afterRepair: true });
  await failed(runs.exhausted, 12, { publicationWithheld: { seq: 11 } });

  // Excluded: an empty answer corrected into a published change (the run succeeded).
  runs.corrected = await run(await task(), 'succeeded', 14);
  await missing(runs.corrected, 4, { correction: 'offered', operations: 0, paths: 0 });
  await event(runs.corrected, 9, 'PR_OPENED', { url: 'https://example.test/pr/1' });
  await event(runs.corrected, 10, 'RUN_COMPLETED', { outcome: 'completed_unverified', usage });
  // An ungated publication with failing tests (published as a draft; succeeded).
  runs.ungated = await run(await task(), 'succeeded', 15);
  await verified(runs.ungated, 4, 'failed');
  await event(runs.ungated, 6, 'RUN_COMPLETED', { outcome: 'completed_unverified', usage });
  // Cancelled after a withheld decision (even with the field on its terminal event).
  runs.cancelled = await run(await task(), 'cancelled', 16);
  await withheld(runs.cancelled, 5, 'failed');
  await event(runs.cancelled, 6, 'RUN_CANCELLED', {
    outcome: 'cancelled',
    publicationWithheld: { seq: 5 },
    usage,
  });
  // A later failure for another reason after a corrected empty answer.
  runs.otherCause = await run(await task(), 'failed', 17);
  await missing(runs.otherCause, 4, { correction: 'offered', operations: 0, paths: 0 });
  await event(runs.otherCause, 8, 'BUDGET_EXHAUSTED', {
    outcome: 'budget_exhausted',
    tokenLimit: 100,
    usage,
  });

  // Malformed or mismatched evidence: all unavailable.
  runs.stringSeq = await run(await task(), 'failed', 18);
  await missing(runs.stringSeq, 5, { correction: 'none', operations: 0, paths: 0 });
  await failed(runs.stringSeq, 6, { repositoryChangeMissing: { seq: '5' } });
  runs.fractionSeq = await run(await task(), 'failed', 19);
  await withheld(runs.fractionSeq, 5, 'failed');
  await failed(runs.fractionSeq, 6, { publicationWithheld: { seq: 5.5 } });
  runs.wrongType = await run(await task(), 'failed', 20);
  await withheld(runs.wrongType, 5, 'failed');
  await failed(runs.wrongType, 6, { repositoryChangeMissing: { seq: 5 } });
  runs.offeredOnly = await run(await task(), 'failed', 21);
  await missing(runs.offeredOnly, 5, { correction: 'offered', operations: 0, paths: 0 });
  await failed(runs.offeredOnly, 6, { repositoryChangeMissing: { seq: 5 } });
  runs.afterTerminal = await run(await task(), 'failed', 22);
  await failed(runs.afterTerminal, 6, { publicationWithheld: { seq: 7 } });
  await withheld(runs.afterTerminal, 7, 'failed');
  runs.notObject = await run(await task(), 'failed', 23);
  await withheld(runs.notObject, 5, 'failed');
  await failed(runs.notObject, 6, { publicationWithheld: 5 });
  runs.hugeSeq = await run(await task(), 'failed', 24);
  await failed(runs.hugeSeq, 6, { publicationWithheld: { seq: 1e12 } });
  // Cross-run: sequence 5 is another run's withholding (runs.withheld); this run recorded none.
  runs.crossRun = await run(await task(), 'failed', 25);
  await failed(runs.crossRun, 6, { publicationWithheld: { seq: 5 } });
  // Historical: only the free-text reason, from before the typed citation.
  runs.legacyChange = await run(await task(), 'failed', 26);
  await missing(runs.legacyChange, 5, { correction: 'none', operations: 0, paths: 0 });
  await failed(runs.legacyChange, 6, reason('repository_change_missing: no net change.'));
  runs.legacyWithheld = await run(await task(), 'failed', 27);
  await withheld(runs.legacyWithheld, 5, 'failed');
  await failed(runs.legacyWithheld, 6, reason('publication_withheld: the final tests failed.'));
  // Recorded but unreadable deciding facts still classify; the facts read null.
  runs.oddFacts = await run(await task(), 'failed', 28);
  await event(runs.oddFacts, 5, 'REPOSITORY_CHANGE_MISSING', {
    correction: 'none',
    baseSha: 7,
    paths: -1,
  });
  await failed(runs.oddFacts, 6, { repositoryChangeMissing: { seq: 5 } });

  // Another tenant: the same causes and title.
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
  runs.bob = await run(bTask, 'failed', 5, bo);
  await missing(
    runs.bob,
    5,
    { correction: 'none', operations: 0, paths: 0 },
    bobTenant,
    bp.company,
  );
  await event(
    runs.bob,
    6,
    'RUN_FAILED',
    { outcome: 'failed', repositoryChangeMissing: { seq: 5 } },
    bobTenant,
    bp.company,
  );
}, 120_000);

afterAll(async () => {
  await stopNative(native?.child);
  await api?.close();
  await db?.drop();
});

describe('run finder: empty change and withheld publication (ADR-0184)', () => {
  it('finds each cause from its verified deciding event, and nothing else', async () => {
    expect(idsOf(await ok(alice, { cause: 'repositoryChangeMissing' }))).toEqual([
      runs.emptyTree,
      runs.reverted,
      runs.oddFacts,
    ]);
    expect(idsOf(await ok(alice, { cause: 'publicationWithheld' }))).toEqual([
      runs.withheld,
      runs.exhausted,
    ]);
    // The auditor reads the same; the project and state filters apply before the cause.
    expect(idsOf(await ok(carol, { cause: 'repositoryChangeMissing', q: TITLE }))).toHaveLength(3);
    expect(
      idsOf(await ok(alice, { cause: 'repositoryChangeMissing', projectId: p.analyticsProject })),
    ).toEqual([runs.reverted]);
    expect(
      idsOf(await ok(alice, { cause: 'publicationWithheld', projectId: p.analyticsProject })),
    ).toEqual([]);
    expect(idsOf(await ok(alice, { cause: 'publicationWithheld', state: 'cancelled' }))).toEqual(
      [],
    );
    // Corrected successes, ungated publications and the cancellation have no cause; a later
    // other failure is classified by its own terminal event.
    const all = await ok(alice, { q: TITLE, limit: '25' });
    const cause = (id: string | undefined) =>
      all.items.find((i) => i.id === id)?.run?.stoppedBecause?.cause;
    expect(cause(runs.corrected)).toBeUndefined();
    expect(cause(runs.ungated)).toBeUndefined();
    expect(cause(runs.cancelled)).toBeUndefined();
    expect(cause(runs.otherCause)).toBe('tokenLimit');
    // Malformed, mismatched, cross-run and historical evidence stays unavailable.
    expect(idsOf(await ok(alice, { cause: 'unavailable' }))).toEqual([
      runs.stringSeq,
      runs.fractionSeq,
      runs.wrongType,
      runs.offeredOnly,
      runs.afterTerminal,
      runs.notObject,
      runs.hugeSeq,
      runs.crossRun,
      runs.legacyChange,
      runs.legacyWithheld,
    ]);
    for (const id of [runs.stringSeq, runs.crossRun, runs.legacyChange])
      expect(all.items.find((i) => i.id === id)?.run?.stoppedBecause?.publication).toBeUndefined();
  });

  it('links the deciding event and shows the recorded base and paths or the test result', async () => {
    const change = (await ok(alice, { cause: 'repositoryChangeMissing' })).items;
    const held = (await ok(alice, { cause: 'publicationWithheld' })).items;
    const of = (items: Page['items'], id: string | undefined) =>
      items.find((i) => i.id === id)?.run?.stoppedBecause;
    expect(of(change, runs.emptyTree)).toEqual({
      cause: 'repositoryChangeMissing',
      terminal: { seq: 10, position: 3, pageAfter: -1 },
      refusal: null,
      read: null,
      publication: {
        decided: { seq: 9, place: { seq: 9, position: 2, pageAfter: -1 } },
        baseSha: BASE,
        paths: 0,
        testResult: null,
        revision: null,
      },
    });
    expect(of(change, runs.reverted)?.publication).toEqual({
      decided: { seq: 5, place: { seq: 5, position: 2, pageAfter: -1 } },
      baseSha: BASE,
      paths: 1,
      testResult: null,
      revision: null,
    });
    expect(of(change, runs.oddFacts)?.publication).toMatchObject({ baseSha: null, paths: null });
    expect(of(held, runs.withheld)).toEqual({
      cause: 'publicationWithheld',
      terminal: { seq: 6, position: 3, pageAfter: -1 },
      refusal: null,
      read: null,
      publication: {
        decided: { seq: 5, place: { seq: 5, position: 2, pageAfter: -1 } },
        baseSha: null,
        paths: null,
        testResult: 'failed',
        revision: REV,
      },
    });
    expect(of(held, runs.exhausted)?.publication).toEqual({
      decided: { seq: 11, place: { seq: 11, position: 4, pageAfter: -1 } },
      baseSha: null,
      paths: null,
      testResult: 'timed_out',
      revision: REV,
    });
    // The final test result stays the run's own latest verification.
    expect(held.find((i) => i.id === runs.exhausted)?.run?.finalTest?.result).toBe('timed_out');
  });

  it('applies the cause before paging and refuses a cursor after the cause or tenant changes', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let first: string | null = null;
    do {
      const page: Page = await ok(alice, {
        cause: 'repositoryChangeMissing',
        limit: '1',
        ...(cursor ? { cursor } : {}),
      });
      seen.push(...idsOf(page));
      cursor = page.nextCursor;
      first ??= cursor;
    } while (cursor);
    expect(seen).toEqual([runs.emptyTree, runs.reverted, runs.oddFacts]);
    expect(first).not.toBeNull();
    const reuse = (c: ApiClient, q: Record<string, string>, t = tenant) =>
      find(c, { limit: '1', cursor: first ?? '', ...q }, t);
    expect((await reuse(alice, { cause: 'publicationWithheld' }).expect(400)).body.code).toBe(
      'invalid_cursor',
    );
    expect((await reuse(alice, { state: 'failed' }).expect(400)).body.code).toBe('invalid_cursor');
    expect(
      (
        await reuse(alice, {
          cause: 'repositoryChangeMissing',
          projectId: p.analyticsProject,
        }).expect(400)
      ).body.code,
    ).toBe('invalid_cursor');
    expect((await reuse(alice, { cause: 'repositoryChangeMissing' })).status).toBe(200);
    expect(
      (await reuse(bob, { cause: 'repositoryChangeMissing' }, bobTenant).expect(400)).body.code,
    ).toBe('invalid_cursor');
  });

  it('keeps to the reader’s tenant; an unknown cause is refused', async () => {
    expect(idsOf(await ok(bob, { cause: 'repositoryChangeMissing' }, bobTenant))).toEqual([
      runs.bob,
    ]);
    expect(idsOf(await ok(alice, { cause: 'repositoryChangeMissing' }))).not.toContain(runs.bob);
    const cross = await find(bob, { cause: 'repositoryChangeMissing' }, tenant);
    expect([403, 404]).toContain(cross.status);
    expect(cross.body.items).toBeUndefined();
    expect((await find(alice, { cause: 'publication_withheld' })).status).toBe(400);
  });

  it('searching makes no workflow or provider call', async () => {
    const wf = api.temporal.workflow;
    const spies = [vi.spyOn(wf, 'start'), vi.spyOn(wf, 'getHandle'), vi.spyOn(globalThis, 'fetch')];
    try {
      await ok(alice, { cause: 'repositoryChangeMissing' });
      await ok(alice, { q: TITLE, cause: 'publicationWithheld', limit: '1' });
      for (const s of spies) expect(s).not.toHaveBeenCalled();
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
