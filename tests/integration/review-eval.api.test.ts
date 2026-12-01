import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, RunMandate } from '@aicos/contracts';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';
import { revisions, type Revision } from '../fixtures/review-eval/revisions.js';

/**
 * tasks/todo.md 3d — equal-budget reviewer pilot (docs/runbooks/review-eval-2026-12-01.md).
 * Arm A: one reviewer. Arm B: the same reviewer plus one grader (ADR-0206) sharing the same pool.
 * Every revision goes through the real path: mandate → published parent → settle-mandate-handoffs
 * → read-only review child(ren) on the Rust workflow worker → real local model (Ollama qwen3:4b)
 * → findings parsed by finish.rs into run_review_findings. Only what a coding run and GitHub
 * produce (the parent's written file and pull request) is arranged, as in run-mandate.api.test.ts.
 * The fixtures are synthetic with defects seeded by construction (see the fixture file).
 *
 * Opt-in: it needs a local Ollama with qwen3:4b and takes minutes. Run with
 *   REVIEW_EVAL=1 REVIEW_EVAL_OUT=<file> AICOS_TEST_NATIVE_WORKFLOWS=true \
 *   AICOS_API_BIN=target/debug/aicos-api AICOS_WORKFLOW_WORKER_BIN=target/debug/aicos-workflow-worker \
 *   npx vitest run --project db tests/integration/review-eval.api.test.ts
 */
const OLLAMA = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
const MODEL = 'qwen3:4b';
const ROUTE = `ollama:${MODEL}`;
const ollamaUp =
  process.env.REVIEW_EVAL === '1' &&
  (await fetch(`${OLLAMA}/api/tags`).then(
    async (r) =>
      r.ok &&
      ((await r.json()) as { models: { name: string }[] }).models.some((m) => m.name === MODEL),
    () => false,
  ));

/** Equal budget per revision: the same review pool in both arms; tokens are what binds locally. */
const POOL_MICROS = 300_000;
const GRADER_MICROS = 150_000;
const TOKENS_A = 6_000;
const TOKENS_B = TOKENS_A / 2;

let db: TestDatabase;
let live: RustTestApi;
let idle: RustTestApi;
let worker: TestWorker;
let alice: ApiClient;
let idleAlice: ApiClient;
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
const ids: Record<string, string> = {};
const queue = `review-eval-${randomUUID()}`;
const idleQueue = `review-eval-idle-${randomUUID()}`;
let prNumber = 0;

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];

async function agent(slug: string, instructions: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions,
          allowedTools: ['task_details'],
          modelRoutes: [ROUTE],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

async function policy(maxTotalTokens: number) {
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: [ROUTE],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens,
        maxDurationSeconds: 600,
        maxCostMicros: 2_000_000,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
}

async function task(r: Revision) {
  const id = (
    await alice
      .post(
        `/v1/projects/${p.analyticsProject}/tasks`,
        {
          title: r.title,
          description: r.description,
          acceptanceCriteria: r.criteria,
          repositoryId: ids.repo,
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}

/** The implementing run finishes with the fixture file written and a pull request opened. */
async function published(runId: string, taskId: string, r: Revision) {
  const [art] = await q<{ id: string }>(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
     VALUES ($1,$2,'file_content','text/plain; charset=utf-8','sha256:'||encode(sha256(convert_to($3,'UTF8')),'hex'),$4,convert_to($3,'UTF8'),$5) RETURNING id`,
    [tenant, p.company, r.content, Buffer.byteLength(r.content), runId],
  );
  await q(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,5,'TOOL_SUCCEEDED',$4)`,
    [
      tenant,
      p.company,
      runId,
      JSON.stringify({ tool: 'workspace_write', path: r.path, artifactId: art!.id }),
    ],
  );
  await q(
    `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
    [runId],
  );
  await q(`UPDATE tasks SET state = 'in_review' WHERE id = $1`, [taskId]);
  prNumber += 1;
  await q(
    `INSERT INTO pull_requests (tenant_id, company_id, repository_id, task_id, run_id, number, url, head_branch, head_sha, base_branch, base_sha, state, observed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'work',$8,'main',$9,'open',now())`,
    [
      tenant,
      p.company,
      ids.repo,
      taskId,
      runId,
      prNumber,
      `https://github.com/acme/insights/pull/${prNumber}`,
      prNumber.toString(16).padStart(40, '1'),
      '0'.repeat(40),
    ],
  );
}

const settle = () =>
  runNativeJob(db.runtimeUrl, 'settle-mandate-handoffs', { TEMPORAL_TASK_QUEUE: queue });
async function handoffSettled(mandateId: string, timeout = 60_000) {
  const until = Date.now() + timeout;
  for (;;) {
    const r = (await settle()) as unknown as { failed: string[] };
    if (r.failed?.length) throw new Error(`handoff job failed: ${r.failed.join('; ')}`);
    const m = RunMandate.parse((await alice.get(`/v1/mandates/${mandateId}`, h).expect(200)).body);
    if (m.handoffs.length > 0 && m.handoffs.every((x) => x.state !== 'requested')) return m;
    if (Date.now() > until) throw new Error(`handoff not settled: ${JSON.stringify(m.handoffs)}`);
    await new Promise((res) => setTimeout(res, 300));
  }
}

interface Finding {
  severity: string;
  path: string | null;
  line: number | null;
  message: string;
}
interface ChildResult {
  role: string;
  runId: string | null;
  handoffState: string;
  refusedReason: string | null;
  state: string | null;
  outcome: string | null;
  failureReason: string | null;
  maxTotalTokens: number | null;
  promptTokens: number;
  completionTokens: number;
  costMicros: number;
  latencyMs: number | null;
  output: string | null;
  findings: Finding[];
}
interface ArmRevisionResult {
  arm: 'A' | 'B';
  revision: string;
  kind: Revision['kind'];
  wallMs: number;
  children: ChildResult[];
}

const matches = (r: Revision, f: Finding) =>
  r.kind === 'defect' &&
  ((f.line != null && f.line >= r.lines![0] - 2 && f.line <= r.lines![1] + 2) ||
    r.keywords!.test(f.message));

async function review(arm: 'A' | 'B', r: Revision): Promise<ArmRevisionResult> {
  const t = await task(r);
  const m = RunMandate.parse(
    (
      await alice
        .post(
          `/v1/tasks/${t}/mandates`,
          {
            agentId: ids.builder,
            reviewerAgentId: ids.reviewer,
            permittedOperations: ['implement', 'request_review'],
            budgetMicros: 900_000,
            reviewShareMicros: POOL_MICROS,
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
            ...(arm === 'B'
              ? { graders: [{ agentId: ids.grader, role: 'grader', shareMicros: GRADER_MICROS }] }
              : {}),
          },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(201)
    ).body,
  );
  const parent = AgentRun.parse(
    (
      await idleAlice
        .post(
          `/v1/tasks/${t}/runs`,
          { agentId: ids.builder, mandateId: m.id },
          { ...h, 'Idempotency-Key': randomUUID() },
        )
        .expect(202)
    ).body,
  );
  const started = Date.now();
  await published(parent.id, t, r);
  const settled = await handoffSettled(m.id);
  const children: ChildResult[] = [];
  for (const x of settled.handoffs) {
    if (x.childRunId)
      await waitForRun(
        alice,
        tenant,
        x.childRunId,
        (run) => !['queued', 'running'].includes(run.state),
        900_000,
      );
  }
  const wallMs = Date.now() - started;
  for (const x of settled.handoffs) {
    const base = {
      role: x.role,
      runId: x.childRunId ?? null,
      handoffState: x.state,
      refusedReason: x.refusedReason ?? null,
    };
    if (!x.childRunId) {
      children.push({
        ...base,
        state: null,
        outcome: null,
        failureReason: null,
        maxTotalTokens: null,
        promptTokens: 0,
        completionTokens: 0,
        costMicros: 0,
        latencyMs: null,
        output: null,
        findings: [],
      });
      continue;
    }
    const [row] = await q<{
      state: string;
      outcome: string | null;
      failure_reason: string | null;
      limits: { maxTotalTokens?: number };
      usage: Record<string, number> | null;
      output: string | null;
      latency_ms: number | null;
    }>(
      `SELECT state, outcome, failure_reason, limits, usage, output,
              (extract(epoch from (ended_at - started_at)) * 1000)::int AS latency_ms
         FROM agent_runs WHERE id = $1`,
      [x.childRunId],
    );
    const [spend] = await q<{ cost: string }>(
      `SELECT coalesce(sum((payload->>'costMicros')::bigint),0)::text AS cost
         FROM run_events WHERE run_id = $1 AND payload ? 'costMicros'`,
      [x.childRunId],
    );
    const findings = await q<Finding & Record<string, unknown>>(
      `SELECT severity, path, line, message FROM run_review_findings WHERE run_id = $1 ORDER BY ordinal`,
      [x.childRunId],
    );
    children.push({
      ...base,
      state: row!.state,
      outcome: row!.outcome,
      failureReason: row!.failure_reason,
      maxTotalTokens: row!.limits?.maxTotalTokens ?? null,
      promptTokens: Number(row!.usage?.promptTokens ?? 0),
      completionTokens: Number(row!.usage?.completionTokens ?? 0),
      costMicros: Number(spend?.cost ?? 0),
      latencyMs: row!.latency_ms,
      output: row!.output,
      findings: findings.map((f) => ({
        severity: f.severity,
        path: f.path,
        line: f.line,
        message: f.message,
      })),
    });
  }
  return { arm, revision: r.id, kind: r.kind, wallMs, children };
}

function summarize(results: ArmRevisionResult[], arm: 'A' | 'B') {
  const mine = results.filter((x) => x.arm === arm);
  let detected = 0;
  let falseOnDefective = 0;
  let falseOnClean = 0;
  let duplicates = 0;
  const missed: string[] = [];
  let unparseable = 0;
  let budgetStops = 0;
  for (const res of mine) {
    const r = revisions.find((x) => x.id === res.revision)!;
    const all = res.children.flatMap((c) => c.findings);
    const hits = all.filter((f) => matches(r, f));
    const misses = all.length - hits.length;
    if (r.kind === 'defect') {
      if (hits.length > 0) detected += 1;
      else missed.push(r.id);
      duplicates += Math.max(0, hits.length - 1);
      falseOnDefective += misses;
    } else falseOnClean += misses;
    for (const c of res.children) {
      if (c.failureReason?.startsWith('review_unparseable')) unparseable += 1;
      if (c.outcome === 'budget_exhausted') budgetStops += 1;
    }
  }
  const runs = mine.flatMap((x) => x.children).filter((c) => c.runId);
  return {
    arm,
    reviewRuns: runs.length,
    detected,
    seeded: revisions.filter((r) => r.kind === 'defect').length,
    missed,
    duplicates,
    falseOnDefective,
    falseOnClean,
    unparseable,
    budgetStops,
    promptTokens: runs.reduce((n, c) => n + c.promptTokens, 0),
    completionTokens: runs.reduce((n, c) => n + c.completionTokens, 0),
    costMicros: runs.reduce((n, c) => n + c.costMicros, 0),
    wallMsTotal: mine.reduce((n, x) => n + x.wallMs, 0),
    wallMsMedian: [...mine.map((x) => x.wallMs)].sort((a, b) => a - b)[Math.floor(mine.length / 2)],
    runLatencyMsTotal: runs.reduce((n, c) => n + (c.latencyMs ?? 0), 0),
  };
}

beforeAll(async () => {
  if (!ollamaUp) return;
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  const log = (line: string) => {
    if (process.env.REVIEW_EVAL_DEBUG || /error|panic/i.test(line)) console.error(`[api] ${line}`);
  };
  live = await startRustApi(db, {
    taskQueue: queue,
    env: { MANDATE_HANDOFF_POLL_MS: '600000' },
    onOutput: log,
  });
  idle = await startRustApi(db, {
    taskQueue: idleQueue,
    env: { MANDATE_HANDOFF_POLL_MS: '600000' },
  });
  worker = await startTestWorker(
    db,
    queue,
    modelRegistry(OLLAMA, { allowLoopbackEndpoints: true }),
    { modelTimeoutMs: 600_000 },
  );
  alice = await live.as('alice@alpha.test');
  idleAlice = await idle.as('alice@alpha.test');
  tenant = await createTenant(alice, 'review-eval');
  h = { 'X-Tenant-Id': tenant };
  p = await seedPortfolio(alice, tenant);
  await policy(TOKENS_A);
  ids.repo = (
    await alice
      .post(
        `/v1/applications/${p.analyticsApp}/repositories`,
        { url: 'https://github.com/acme/insights' },
        h,
      )
      .expect(201)
  ).body.id as string;
  ids.builder = await agent('builder', 'Implement the task carefully.');
  ids.reviewer = await agent(
    'reviewer',
    'You review changes for defects against the task and its acceptance criteria.',
  );
  ids.grader = await agent(
    'grader',
    'You are an independent second reader. Read the change line by line and report defects against the task and its acceptance criteria.',
  );
}, 300_000);

afterAll(async () => {
  await worker?.stop();
  await live?.close();
  await idle?.close();
  await db?.drop();
});

describe('equal-budget reviewer pilot (tasks 3d)', () => {
  it.skipIf(!ollamaUp)(
    'runs every synthetic revision through one reviewer (A) and reviewer + grader (B)',
    async () => {
      const results: ArmRevisionResult[] = [];
      await policy(TOKENS_A);
      for (const r of revisions) results.push(await review('A', r));
      await policy(TOKENS_B);
      for (const r of revisions) results.push(await review('B', r));

      const summary = [summarize(results, 'A'), summarize(results, 'B')];
      const out = {
        model: ROUTE,
        poolMicros: POOL_MICROS,
        tokensA: TOKENS_A,
        tokensB: TOKENS_B,
        summary,
        results,
      };
      if (process.env.REVIEW_EVAL_OUT)
        writeFileSync(process.env.REVIEW_EVAL_OUT, JSON.stringify(out, null, 2));
      console.log(`REVIEW_EVAL ${JSON.stringify(summary)}`);

      // The pilot measures; it does not decide here. It only checks that the path ran for real.
      const runs = results.flatMap((x) => x.children);
      expect(results.filter((x) => x.arm === 'A').every((x) => x.children.length === 1)).toBe(true);
      expect(results.filter((x) => x.arm === 'B').every((x) => x.children.length === 2)).toBe(true);
      for (const c of runs) {
        expect(c.handoffState).toBe('started');
        expect(['succeeded', 'failed']).toContain(c.state);
        expect(c.promptTokens).toBeGreaterThan(0);
      }
      // Child limits carry the equal token budget of their arm.
      for (const x of results)
        for (const c of x.children)
          expect(c.maxTotalTokens).toBe(x.arm === 'A' ? TOKENS_A : TOKENS_B);
    },
    3_600_000,
  );
});
