import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelResponse } from '@aicos/agent-runtime';
import {
  AgentRun,
  CompanyAdmission,
  ExecutionPolicy,
  InvitationCreated,
  RunReviewList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0197 / tasks R2: an independent, read-only review of a finished run's published change.
 * What only a run or GitHub produces (the implementing run's writes, test log, pull request) is
 * arranged directly; the review is requested through the API and runs through Temporal and the
 * real worker with a scripted model. The reviewer is offered no writing tools whatever its grants
 * say: even when the model asks to write, test or merge, nothing is attempted. Its findings are
 * tied to the pinned head commit and stop counting once the head moves. Real PostgreSQL with RLS,
 * Keycloak and Temporal.
 */
let db: TestDatabase;
let live: RustTestApi; // a worker serves its queue
let idle: RustTestApi; // nobody serves its queue: runs stay queued
let worker: TestWorker;
let alice: ApiClient; // owner
let idleAlice: ApiClient;
let carol: ApiClient; // auditor
let bob: ApiClient; // another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const queue = `review-${randomUUID()}`;
const idleQueue = `review-idle-${randomUUID()}`;
const sha = (c: string) => c.repeat(40);
let prNumber = 0;

type Step = Partial<ModelResponse>;
let answer: (step: number) => Step = () => ({ content: '{"findings":[]}' });
const modelFor = () =>
  new ScriptedModel((_s, messages) => {
    return {
      ...answer((messages as { role: string }[]).filter((m) => m.role === 'assistant').length),
      promptTokens: 10,
      completionTokens: 10,
    };
  });

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const post = (who: ApiClient, runId: string, agentId: string, key = randomUUID()) =>
  who.post(`/v1/agent-runs/${runId}/reviews`, { agentId }, { ...h, 'Idempotency-Key': key });
const reviews = async (runId: string, who = alice) =>
  RunReviewList.parse((await who.get(`/v1/agent-runs/${runId}/reviews`, h).expect(200)).body);

async function agent(slug: string, tools: string[]) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Be careful.',
          allowedTools: tools,
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

/** A task in review whose implementing run finished with one written file, a test log and a PR. */
async function implemented(title: string, opts: { pr?: boolean } = {}) {
  const task = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        {
          title,
          description: 'Add totals.',
          acceptanceCriteria: ['Totals include tax'],
          repositoryId: ids.repo,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [task]);
  const run = AgentRun.parse(
    (
      await idleAlice
        .post(
          `/v1/tasks/${task}/runs`,
          { agentId: ids.builder },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  const content = 'export const total = (a, b) => a + b;\n';
  const [art] = await q<{ id: string }>(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
     VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,convert_to($5,'UTF8'),$6) RETURNING id`,
    [
      tenant,
      p.company,
      `sha256:${sha('a').slice(0, 64)}${'a'.repeat(24)}`,
      Buffer.byteLength(content),
      content,
      run.id,
    ],
  );
  const log = 'ok 1 - totals\n# pass 1\n';
  const [testLog] = await q<{ id: string }>(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
     VALUES ($1,$2,'test_log','text/plain; charset=utf-8',$3,$4,convert_to($5,'UTF8'),$6) RETURNING id`,
    [tenant, p.company, `sha256:${'b'.repeat(64)}`, Buffer.byteLength(log), log, run.id],
  );
  await q(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES
       ($1,$2,$3,5,'TOOL_SUCCEEDED',$4), ($1,$2,$3,6,'SANDBOX_EXECUTED',$5)`,
    [
      tenant,
      p.company,
      run.id,
      JSON.stringify({
        tool: 'workspace_write',
        path: 'src/total.js',
        sha256: `sha256:${'c'.repeat(64)}`,
        artifactId: art!.id,
      }),
      JSON.stringify({
        purpose: 'pre-publish verification',
        exitCode: 0,
        timedOut: false,
        artifactId: testLog!.id,
      }),
    ],
  );
  await q(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [run.id],
  );
  await q(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [task]);
  if (opts.pr !== false) {
    prNumber += 1;
    await q(
      `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open',now())`,
      [
        tenant,
        p.company,
        ids.repo,
        task,
        run.id,
        prNumber,
        `https://github.com/acme/insights/pull/${prNumber}`,
        sha('1'),
        sha('0'),
      ],
    );
  }
  return { task, run: run.id };
}

/** Everything a reviewer could have caused outside its own run record. */
const sideEffects = async (reviewRun: string) =>
  (
    await q<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM pool_jobs WHERE run_id = $1) AS pool_jobs,
              (SELECT count(*)::int FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'publication') AS publications,
              (SELECT count(*)::int FROM approval_requests WHERE run_id = $1) AS approvals,
              (SELECT count(*)::int FROM pull_requests WHERE run_id = $1) AS prs,
              (SELECT count(*)::int FROM run_publication_checks WHERE run_id = $1) AS publication_checks,
              (SELECT count(*)::int FROM run_events WHERE run_id = $1 AND type IN ('WORKSPACE_PREPARED','SANDBOX_EXECUTED','PR_OPENED','TOOL_SUCCEEDED')) AS effect_events,
              (SELECT count(*)::int FROM task_transitions WHERE run_id = $1) AS transitions`,
      [reviewRun],
    )
  )[0];

beforeAll(async () => {
  // Review runs exist only in the shipped Rust workflows; the legacy TypeScript test worker lacks them.
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  live = await startRustApi(db, { taskQueue: queue });
  idle = await startRustApi(db, { taskQueue: idleQueue });
  worker = await startTestWorker(db, queue, modelFor);
  alice = await live.as('alice@alpha.test');
  idleAlice = await idle.as('alice@alpha.test');
  carol = await live.as('carol@alpha.test');
  bob = await live.as('bob@beta.test');
  tenant = await createTenant(alice, 'review');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'review-other') };
  const inv = InvitationCreated.parse(
    (await alice.post(`/v1/tenants/${tenant}/invitations`, { role: 'auditor' }).expect(201)).body,
  );
  await carol.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  p = await seedPortfolio(alice, tenant);
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: [
          'task_details',
          'workspace_read',
          'workspace_write',
          'workspace_list',
          'run_tests',
          'request_pull_request_merge',
        ],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/insights' },
        h,
      )
      .expect(201)
  ).body.id as string;
  ids.builder = await agent('builder', ['task_details']);
  // Granted every writing tool: the review path must still offer none of them.
  ids.reviewer = await agent('reviewer', [
    'task_details',
    'workspace_read',
    'workspace_write',
    'workspace_list',
    'run_tests',
    'request_pull_request_merge',
  ]);
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await live?.close();
  await idle?.close();
  await db?.drop();
});

describe('independent read-only review (ADR-0197)', () => {
  it('reads only the pinned evidence, offers no writing tools, records findings tied to the head, and changes nothing else', async () => {
    const { task, run } = await implemented('Totals');
    // The model tries to write, test and ask for a merge before answering: none of it is offered.
    answer = (step) =>
      step === 0
        ? {
            toolCalls: [
              {
                id: 'w',
                name: 'workspace_write',
                arguments: { path: 'src/total.js', content: 'hacked' },
              },
              { id: 't', name: 'run_tests', arguments: {} },
            ],
          }
        : {
            content: JSON.stringify({
              findings: [
                {
                  severity: 'high',
                  path: 'src/total.js',
                  line: 1,
                  criterion: 'Totals include tax',
                  message: 'Tax is never added.',
                },
              ],
            }),
          };
    const before = await q<{ state: string; version: number }>(
      'SELECT state, version FROM tasks WHERE id = $1',
      [task],
    );
    const started = AgentRun.parse((await post(alice, run, ids.reviewer).expect(202)).body);
    const done = await waitForRun(
      alice,
      tenant,
      started.id,
      (r) => !['queued', 'running'].includes(r.state),
      90_000,
    );
    expect(done.state).toBe('succeeded');
    // The pinned evidence: file content, the test log, the criteria and the head, with its digest.
    const [pinned] = await q<{ bundle: string; digest: string; head_sha: string }>(
      'SELECT bundle::text AS bundle, digest, head_sha FROM run_review_bundles WHERE run_id = $1',
      [started.id],
    );
    expect(pinned!.head_sha).toBe(sha('1'));
    for (const part of ['export const total', '# pass 1', 'Totals include tax', 'src/total.js'])
      expect(pinned!.bundle).toContain(part);
    // Offered tools: read-only only.
    const [startedEvent] = await q<{ payload: { tools: string[]; offeredTools?: string[] } }>(
      `SELECT payload FROM run_events WHERE run_id = $1 AND type = 'RUN_STARTED'`,
      [started.id],
    );
    expect(startedEvent!.payload.tools).toEqual(['task_details']);
    expect(startedEvent!.payload.offeredTools ?? []).toEqual([]);
    expect(await sideEffects(started.id)).toEqual({
      pool_jobs: 0,
      publications: 0,
      approvals: 0,
      prs: 0,
      publication_checks: 0,
      effect_events: 0,
      transitions: 0,
    });
    // Both requests were refused before anything ran (the fence row each call records is not an effect).
    expect(
      await q(
        `SELECT payload->>'tool' AS tool FROM run_events WHERE run_id = $1 AND type = 'TOOL_REJECTED' ORDER BY seq`,
        [started.id],
      ),
    ).toEqual([{ tool: 'workspace_write' }, { tool: 'run_tests' }]);
    // The reviewed task and run are untouched.
    expect(await q('SELECT state, version FROM tasks WHERE id = $1', [task])).toEqual(before);
    expect(await q('SELECT state FROM agent_runs WHERE id = $1', [run])).toEqual([
      { state: 'succeeded' },
    ]);

    const list = await reviews(run);
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      runId: started.id,
      headSha: sha('1'),
      baseSha: sha('0'),
      current: true,
      state: 'succeeded',
      findings: [
        {
          severity: 'high',
          path: 'src/total.js',
          line: 1,
          criterion: 'Totals include tax',
          message: 'Tax is never added.',
        },
      ],
    });
    expect((await reviews(run, carol)).items).toHaveLength(1);

    // The head moves: the old findings no longer describe the change.
    await q('UPDATE pull_requests SET head_sha = $2 WHERE run_id = $1', [run, sha('2')]);
    const moved = await reviews(run);
    expect(moved.currentHeadSha).toBe(sha('2'));
    expect(moved.items[0]!.current).toBe(false);
    // Findings and bundles are append-only.
    await expect(
      db.su.query(`UPDATE run_review_findings SET message = 'x' WHERE run_id = $1`, [started.id]),
    ).rejects.toThrow();
    await expect(
      db.su.query(`DELETE FROM run_review_bundles WHERE run_id = $1`, [started.id]),
    ).rejects.toThrow();
  }, 120_000);

  it('an empty review is recorded as no findings; an answer in another format fails with nothing recorded', async () => {
    const a = await implemented('Clean change');
    answer = () => ({ content: '{"findings":[]}' });
    const clean = AgentRun.parse((await post(alice, a.run, ids.reviewer).expect(202)).body);
    expect(
      (
        await waitForRun(
          alice,
          tenant,
          clean.id,
          (r) => !['queued', 'running'].includes(r.state),
          90_000,
        )
      ).state,
    ).toBe('succeeded');
    expect((await reviews(a.run)).items[0]!.findings).toEqual([]);

    const b = await implemented('Chatty reviewer');
    answer = () => ({ content: 'Looks great to me!' });
    const chatty = AgentRun.parse((await post(alice, b.run, ids.reviewer).expect(202)).body);
    const r = await waitForRun(
      alice,
      tenant,
      chatty.id,
      (x) => !['queued', 'running'].includes(x.state),
      90_000,
    );
    expect(r.state).toBe('failed');
    expect(
      AgentRun.parse((await alice.get(`/v1/agent-runs/${chatty.id}`, h).expect(200)).body)
        .failureReason,
    ).toMatch(/review_unparseable/);
    expect(await q('SELECT 1 FROM run_review_findings WHERE run_id = $1', [chatty.id])).toEqual([]);
  }, 180_000);

  it('a replayed request returns the same review; a second concurrent request is refused; one review is live at a time', async () => {
    const { run } = await implemented('Duplicate delivery');
    const key = randomUUID();
    // Requested through the idle API: the review stays queued.
    const first = await idleAlice.post(
      `/v1/agent-runs/${run}/reviews`,
      { agentId: ids.reviewer },
      { ...h, 'Idempotency-Key': key },
    );
    const replay = await idleAlice.post(
      `/v1/agent-runs/${run}/reviews`,
      { agentId: ids.reviewer },
      { ...h, 'Idempotency-Key': key },
    );
    expect(first.status).toBe(202);
    expect(replay.status).toBe(202);
    expect(replay.body.id).toBe(first.body.id);
    const other = await idleAlice.post(
      `/v1/agent-runs/${run}/reviews`,
      { agentId: ids.reviewer },
      { ...h, 'Idempotency-Key': randomUUID() },
    );
    expect(other.status).toBe(409);
    expect(other.body.code).toBe('review_in_progress');
    expect(await q('SELECT id FROM agent_runs WHERE review_of_run_id = $1', [run])).toHaveLength(1);
  });

  it('refuses the same employee, a run without a published change, a review of a review, a paused company, an auditor and another tenant', async () => {
    const { run } = await implemented('Refusals');
    const same = await post(alice, run, ids.builder);
    expect([same.status, same.body.code]).toEqual([409, 'reviewer_not_independent']);
    const nopr = await implemented('No PR', { pr: false });
    const unpublished = await post(alice, nopr.run, ids.reviewer);
    expect([unpublished.status, unpublished.body.code]).toEqual([409, 'review_unavailable']);
    const [anyReview] = await q<{ id: string }>(
      'SELECT id FROM agent_runs WHERE review_of_run_id IS NOT NULL AND state = $1 LIMIT 1',
      ['succeeded'],
    );
    if (anyReview) {
      const nested = await post(alice, anyReview.id, ids.builder);
      expect([nested.status, nested.body.code]).toEqual([409, 'review_unavailable']);
    }
    await post(carol, run, ids.reviewer).expect(403);
    await bob
      .post(
        `/v1/agent-runs/${run}/reviews`,
        { agentId: ids.reviewer },
        { ...bh, 'Idempotency-Key': randomUUID() },
      )
      .expect(404);
    await bob.get(`/v1/agent-runs/${run}/reviews`, bh).expect(404);
    await alice
      .post(
        `/v1/agent-runs/${run}/reviews`,
        { agentId: 'nope' },
        { ...h, 'Idempotency-Key': randomUUID() },
      )
      .expect(400);
    const adm = CompanyAdmission.parse(
      (await alice.get(`/v1/companies/${p.company}/admission`, h).expect(200)).body,
    );
    await alice
      .put(
        `/v1/companies/${p.company}/admission`,
        { paused: true, reason: 'Hold' },
        { ...h, 'If-Match': `"${adm.generation}"` },
      )
      .expect(200);
    const paused = await post(alice, run, ids.reviewer);
    expect([paused.status, paused.body.code]).toEqual([409, 'company_paused']);
    await alice
      .put(
        `/v1/companies/${p.company}/admission`,
        { paused: false, reason: 'Done' },
        { ...h, 'If-Match': `"${adm.generation + 1}"` },
      )
      .expect(200);
    expect(await q('SELECT id FROM agent_runs WHERE review_of_run_id = $1', [run])).toEqual([]);
  });
});
