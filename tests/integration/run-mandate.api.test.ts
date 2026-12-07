import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelResponse } from '@aicos/agent-runtime';
import {
  AgentRun,
  ExecutionPolicy,
  InvitationCreated,
  RunMandate,
  RunMandatePreview,
  RunReviewList,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0201 / tasks 3a, 3b: a sponsor approves a mandate (exact terms previewed first), the
 * implementing run starts under it with the implementer's part of the budget, and when that run
 * has published, the platform starts exactly one read-only review child bound to the named
 * reviewer, with only the reserved share. Revocation and expiry stop queued and running work under
 * the mandate. What only a run or GitHub produces (the parent's writes and pull request) is
 * arranged directly; the handoff job, the child and its findings run for real (Rust workflows).
 */
let db: TestDatabase;
let live: RustTestApi;
let idle: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner, sponsor
let idleAlice: ApiClient;
let carol: ApiClient; // auditor
let bob: ApiClient; // other tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
const ids: Record<string, string> = {};
const queue = `mandate-${randomUUID()}`;
const idleQueue = `mandate-idle-${randomUUID()}`;
let prNumber = 0;

type Step = Partial<ModelResponse> & { delayMs?: number };
let answer: (turn: number) => Step = () => ({ content: '{"findings":[]}' });
const modelFor = () =>
  new ScriptedModel((_s, messages) => ({
    ...answer((messages as { role: string }[]).filter((m) => m.role === 'assistant').length),
    promptTokens: 10,
    completionTokens: 10,
  }));
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const later = (ms: number) => new Date(Date.now() + ms).toISOString();
const terms = (over: Record<string, unknown> = {}) => ({
  agentId: ids.builder,
  reviewerAgentId: ids.reviewer,
  permittedOperations: ['implement', 'request_review'],
  budgetMicros: 900_000,
  reviewShareMicros: 300_000,
  expiresAt: later(3_600_000),
  ...over,
});
const approve = async (task: string, over: Record<string, unknown> = {}, key = randomUUID()) =>
  RunMandate.parse(
    (
      await alice
        .post(`/v1/tasks/${task}/mandates`, terms(over), { ...h, 'Idempotency-Key': key })
        .expect(201)
    ).body,
  );
const mandate = async (id: string) =>
  RunMandate.parse((await alice.get(`/v1/mandates/${id}`, h).expect(200)).body);

async function agent(slug: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Be careful.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function task(title: string) {
  const id = (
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
  await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}
/** The implementing run finishes with one written file and a pull request (what a worker and GitHub produce). */
async function published(runId: string, taskId: string) {
  const content = 'export const total = (a, b) => a + b;\n';
  const [art] = await q<{ id: string }>(
    `INSERT INTO artifacts (tenant_id, company_id, kind, content_type, sha256, size_bytes, bytes, run_id)
     VALUES ($1,$2,'file_content','text/plain; charset=utf-8',$3,$4,convert_to($5,'UTF8'),$6) RETURNING id`,
    [tenant, p.company, `sha256:${'a'.repeat(64)}`, Buffer.byteLength(content), content, runId],
  );
  await q(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload) VALUES ($1,$2,$3,5,'TOOL_SUCCEEDED',$4)`,
    [
      tenant,
      p.company,
      runId,
      JSON.stringify({ tool: 'workspace_write', path: 'src/total.js', artifactId: art!.id }),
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
      '1'.repeat(40),
      '0'.repeat(40),
    ],
  );
}
const startUnder = (taskId: string, mandateId: string, agentId = ids.builder!) =>
  idleAlice.post(
    `/v1/tasks/${taskId}/runs`,
    { agentId, mandateId },
    { ...h, 'Idempotency-Key': randomUUID() },
  );
/** One pass of the handoff job, dispatching onto the queue the test worker serves. */
const settle = () =>
  runNativeJob(db.runtimeUrl, 'settle-mandate-handoffs', { TEMPORAL_TASK_QUEUE: queue });
async function handoffSettled(mandateId: string, timeout = 30_000) {
  const until = Date.now() + timeout;
  for (;;) {
    const r = (await settle()) as unknown as { failed: string[] };
    if (r.failed?.length) throw new Error(`handoff job failed: ${r.failed.join('; ')}`);
    const m = await mandate(mandateId);
    if (m.handoffs.length > 0 && m.handoffs.every((x) => x.state !== 'requested')) return m;
    if (Date.now() > until) throw new Error(`handoff not settled: ${JSON.stringify(m.handoffs)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  live = await startRustApi(db, { taskQueue: queue, env: { MANDATE_HANDOFF_POLL_MS: '300' } });
  idle = await startRustApi(db, {
    taskQueue: idleQueue,
    env: { MANDATE_HANDOFF_POLL_MS: '600000' },
  });
  worker = await startTestWorker(db, queue, modelFor);
  alice = await live.as('alice@alpha.test');
  idleAlice = await idle.as('alice@alpha.test');
  carol = await live.as('carol@alpha.test');
  bob = await live.as('bob@beta.test');
  tenant = await createTenant(alice, 'mandate');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'mandate-other') };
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
        allowedTools: ['task_details'],
        allowedModelRoutes: ['test:scripted'],
        maxSteps: 6,
        maxToolCalls: 6,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: 2_000_000,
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
  ids.builder = await agent('builder');
  ids.reviewer = await agent('reviewer');
  ids.other = await agent('other');
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await live?.close();
  await idle?.close();
  await db?.drop();
});

describe('mandates and the reviewer handoff (ADR-0201)', () => {
  it('previews the exact terms, approves once per idempotency key, and caps the implementing run at its part of the budget', async () => {
    const t = await task('Mandated totals');
    const preview = RunMandatePreview.parse(
      (await alice.post(`/v1/tasks/${t}/mandates/preview`, terms(), h).expect(200)).body,
    );
    expect(preview.terms).toMatchObject({
      implementerBudgetMicros: 600_000,
      reviewShareMicros: 300_000,
    });
    expect(preview.summary.lines.join(' ')).toMatch(/builder may spend up to \$0\.60/);
    expect(preview.summary.lines.join(' ')).toMatch(
      /reviewer reviews it read-only with up to \$0\.30/,
    );
    expect(await q('SELECT 1 FROM run_mandates')).toEqual([]);
    const key = randomUUID();
    const fixed = { expiresAt: later(3_600_000) };
    const m = await approve(t, fixed, key);
    expect((await approve(t, fixed, key)).id).toBe(m.id);
    expect(m).toMatchObject({
      status: 'active',
      budgetMicros: 900_000,
      reviewShareMicros: 300_000,
    });

    const run = AgentRun.parse((await startUnder(t, m.id).expect(202)).body);
    const [row] = await q<{ cap: string; mandate: string }>(
      `SELECT (limits->>'maxCostMicros') AS cap, mandate_id::text AS mandate FROM agent_runs WHERE id = $1`,
      [run.id],
    );
    expect(row).toEqual({ cap: '600000', mandate: m.id });
    // One implementing run per mandate.
    await q(
      `UPDATE agent_runs SET state = 'failed', outcome = 'failed', ended_at = now(), failure_reason = 'test' WHERE id = $1`,
      [run.id],
    );
    await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [t]);
    const again = await startUnder(t, m.id);
    expect([again.status, again.body.code]).toEqual([409, 'mandate_unavailable']);
  });

  it('a published run gets exactly one bound, budget-limited, read-only review child, whose findings come back', async () => {
    const t = await task('Hand off once');
    const m = await approve(t);
    const parent = AgentRun.parse((await startUnder(t, m.id).expect(202)).body);
    answer = () => ({
      content: JSON.stringify({
        findings: [{ severity: 'medium', path: 'src/total.js', line: 1, message: 'No tax.' }],
      }),
    });
    await published(parent.id, t);
    const settled = await handoffSettled(m.id);
    expect(settled.handoffs).toHaveLength(1);
    const handoff = settled.handoffs[0]!;
    expect(handoff).toMatchObject({ parentRunId: parent.id, state: 'started' });
    // A second delivery of the same completion creates nothing new.
    await q('SELECT * FROM auth.claim_mandate_handoffs(20, 120)');
    await q('SELECT * FROM auth.claim_mandate_handoffs(20, 120)');
    expect(
      await q('SELECT id FROM run_handoffs WHERE parent_run_id = $1', [parent.id]),
    ).toHaveLength(1);
    const [child] = await q<{
      agent: string;
      review_of: string;
      mandate: string;
      cap: string;
      initiated_by: string;
    }>(
      `SELECT agent_id::text AS agent, review_of_run_id::text AS review_of, mandate_id::text AS mandate,
              limits->>'maxCostMicros' AS cap, initiated_by::text FROM agent_runs WHERE id = $1`,
      [handoff.childRunId],
    );
    expect(child).toMatchObject({
      agent: ids.reviewer,
      review_of: parent.id,
      mandate: m.id,
      cap: '300000',
      initiated_by: m.sponsorId,
    });
    const done = await waitForRun(
      alice,
      tenant,
      handoff.childRunId!,
      (r) => !['queued', 'running'].includes(r.state),
      60_000,
    );
    expect(done.state).toBe('succeeded');
    const reviews = RunReviewList.parse(
      (await alice.get(`/v1/agent-runs/${parent.id}/reviews`, h).expect(200)).body,
    );
    expect(reviews.items[0]).toMatchObject({
      runId: handoff.childRunId,
      current: true,
      findings: [{ severity: 'medium', message: 'No tax.' }],
    });
    const audits = await q<{ action: string }>(
      `SELECT action FROM audit_events WHERE resource_id = $1`,
      [handoff.id],
    );
    expect(audits.map((a) => a.action)).toEqual(['run_handoff.started']);
    expect((await mandate(m.id)).runs.map((r) => r.role).sort()).toEqual([
      'implementer',
      'reviewer',
    ]);
    // ADR-0209: the parent's trace records the handoff and links to the child's trace (and back).
    const spans = await q<{
      run_id: string;
      name: string;
      trace_id: string;
      links: { traceId: string; source: string }[];
    }>(
      `SELECT run_id::text, name, trace_id, links FROM trace_spans WHERE name IN ('handoff.started','handoff.received')`,
    );
    const started = spans.find((x) => x.name === 'handoff.started' && x.run_id === parent.id)!;
    const received = spans.find(
      (x) => x.name === 'handoff.received' && x.run_id === handoff.childRunId,
    )!;
    expect(started.links[0]).toMatchObject({ source: 'platform', traceId: received.trace_id });
    expect(received.links[0]).toMatchObject({ source: 'platform', traceId: started.trace_id });
    // Every model spend reservation of the child has its span.
    const [counts] = await q<{ reservations: number; spans: number }>(
      `SELECT (SELECT count(*)::int FROM model_spend_reservations WHERE agent_run_id = $1) AS reservations,
              (SELECT count(*)::int FROM trace_spans WHERE run_id = $1 AND name = 'model.reserved') AS spans`,
      [handoff.childRunId],
    );
    expect(counts!.spans).toBe(counts!.reservations);
  }, 120_000);

  it('a mandate revoked before the handoff starts no child; one revoked while the reviewer works stops it at its next effect', async () => {
    const t1 = await task('Revoked before handoff');
    const m1 = await approve(t1);
    const p1 = AgentRun.parse((await startUnder(t1, m1.id).expect(202)).body);
    await alice
      .post(
        `/v1/mandates/${m1.id}/revoke`,
        { reason: 'Scope changed' },
        { ...h, 'If-Match': `"${m1.version}"` },
      )
      .expect(200);
    await published(p1.id, t1);
    const refused = await handoffSettled(m1.id);
    expect(refused.handoffs[0]).toMatchObject({ state: 'refused', childRunId: null });
    expect(refused.handoffs[0]!.refusedReason).toMatch(/revoked/);
    expect(await q('SELECT id FROM agent_runs WHERE review_of_run_id = $1', [p1.id])).toEqual([]);

    const t2 = await task('Revoked during review');
    const m2 = await approve(t2);
    const p2 = AgentRun.parse((await startUnder(t2, m2.id).expect(202)).body);
    // The reviewer's first answer takes a while and asks for a tool; revoke meanwhile.
    answer = (turn) =>
      turn === 0
        ? { toolCalls: [{ id: 'td', name: 'task_details', arguments: {} }], delayMs: 4000 }
        : { content: '{"findings":[]}' };
    await published(p2.id, t2);
    const started = await handoffSettled(m2.id);
    const child = started.handoffs[0]!.childRunId!;
    await waitForRun(alice, tenant, child, (r) => r.state === 'running', 30_000);
    const current = await mandate(m2.id);
    await alice
      .post(
        `/v1/mandates/${m2.id}/revoke`,
        { reason: 'Stop now' },
        { ...h, 'If-Match': `"${current.version}"` },
      )
      .expect(200);
    const done = await waitForRun(
      alice,
      tenant,
      child,
      (r) => !['queued', 'running'].includes(r.state),
      60_000,
    );
    expect(done.state).toBe('failed');
    expect(
      AgentRun.parse((await alice.get(`/v1/agent-runs/${child}`, h).expect(200)).body)
        .failureReason,
    ).toMatch(/mandate_inactive/);
    expect(await q(`SELECT 1 FROM run_review_findings WHERE run_id = $1`, [child])).toEqual([]);
  }, 120_000);

  it('renews for more time without new consent; anything broader needs a new mandate; a suspended sponsor or retired reviewer authorizes no child', async () => {
    const t = await task('Renewal');
    const m = await approve(t);
    const until = later(7 * 86_400_000);
    const renewed = RunMandate.parse(
      (
        await alice
          .post(
            `/v1/mandates/${m.id}/renew`,
            { expiresAt: until, budgetMicros: 900_000 },
            { ...h, 'If-Match': `"${m.version}"` },
          )
          .expect(200)
      ).body,
    );
    expect(renewed).toMatchObject({
      version: m.version + 1,
      budgetMicros: 900_000,
      reviewShareMicros: 300_000,
      status: 'active',
    });
    expect(renewed.renewals).toHaveLength(1);
    expect(new Date(renewed.expiresAt).getTime()).toBe(new Date(until).getTime());
    const broader = await alice.post(
      `/v1/mandates/${m.id}/renew`,
      { expiresAt: later(8 * 86_400_000), budgetMicros: 2_000_000 },
      { ...h, 'If-Match': `"${renewed.version}"` },
    );
    expect([broader.status, broader.body.code]).toEqual([409, 'mandate_change_requires_consent']);
    const ops = await alice.post(
      `/v1/mandates/${m.id}/renew`,
      { expiresAt: later(8 * 86_400_000), permittedOperations: ['implement'] },
      { ...h, 'If-Match': `"${renewed.version}"` },
    );
    expect([ops.status, ops.body.code]).toEqual([409, 'mandate_change_requires_consent']);
    await alice
      .post(
        `/v1/mandates/${m.id}/renew`,
        { expiresAt: later(3_600_000) },
        { ...h, 'If-Match': `"${renewed.version}"` },
      )
      .expect(400);
    await alice
      .post(
        `/v1/mandates/${m.id}/renew`,
        { expiresAt: later(40 * 86_400_000) },
        { ...h, 'If-Match': `"${renewed.version}"` },
      )
      .expect(400);
    await alice
      .post(
        `/v1/mandates/${m.id}/renew`,
        { expiresAt: later(9 * 86_400_000) },
        { ...h, 'If-Match': '"1"' },
      )
      .expect(412);
    // Direct term edits stay impossible.
    await expect(
      db.su.query(`UPDATE run_mandates SET review_share_micros = 1 WHERE id = $1`, [m.id]),
    ).rejects.toThrow();

    // A retired reviewer authorizes no child.
    const t2 = await task('Retired reviewer');
    const retiring = await agent('retiring-reviewer');
    const m2 = await approve(t2, { reviewerAgentId: retiring });
    const p2 = AgentRun.parse((await startUnder(t2, m2.id).expect(202)).body);
    await q(`UPDATE agents SET status = 'retired' WHERE id = $1`, [retiring]);
    await published(p2.id, t2);
    const settled = await handoffSettled(m2.id);
    expect(settled.handoffs[0]).toMatchObject({ state: 'refused', childRunId: null });
    expect(settled.handoffs[0]!.refusedReason).toMatch(/no longer an active AI employee/);
  }, 120_000);

  it('fans out to graders within one shared review pool: the last allowance is reserved once', async () => {
    const t = await task('Fan out');
    const g1 = await agent('grader-one');
    const g2 = await agent('adviser-two');
    const graders = [
      { agentId: g1, role: 'grader', shareMicros: 200_000 },
      { agentId: g2, role: 'adviser', shareMicros: 200_000 },
    ];
    const preview = RunMandatePreview.parse(
      (await alice.post(`/v1/tasks/${t}/mandates/preview`, terms({ graders }), h).expect(200)).body,
    );
    expect(preview.summary.lines.join(' ')).toMatch(/grader-one also reads it as a grader/);
    expect(preview.summary.lines.join(' ')).toMatch(
      /whoever starts after the pool runs out is refused/,
    );
    // A grader cannot be the implementer, appear twice, or ask for more than the pool.
    for (const bad of [
      [{ agentId: ids.builder, role: 'grader', shareMicros: 1 }],
      [graders[0], graders[0]],
      [{ agentId: g1, role: 'grader', shareMicros: 400_000 }],
      [{ agentId: g1, role: 'boss', shareMicros: 1 }],
    ])
      await alice.post(`/v1/tasks/${t}/mandates/preview`, terms({ graders: bad }), h).expect(400);
    const m = await approve(t, { graders });
    expect(m.graders).toHaveLength(2);
    const parent = AgentRun.parse((await startUnder(t, m.id).expect(202)).body);
    answer = () => ({ content: '{"findings":[]}' });
    await published(parent.id, t);
    const settled = await handoffSettled(m.id);
    expect(settled.handoffs).toHaveLength(3);
    const by = Object.fromEntries(settled.handoffs.map((x) => [x.role, x]));
    expect(by.reviewer).toMatchObject({ state: 'started' });
    const started = settled.handoffs.filter((x) => x.state === 'started');
    const refused = settled.handoffs.filter((x) => x.state === 'refused');
    expect(started).toHaveLength(2);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.refusedReason).toMatch(/review budget exhausted/);
    const reserved = started.reduce((n, x) => n + (x.reservedMicros ?? 0), 0);
    expect(reserved).toBeLessThanOrEqual(m.reviewShareMicros);
    // Each child's cost limit is its reservation; every child is read-only.
    for (const x of started) {
      const [row] = await q<{ cap: string; review_of: string; tools: string[] }>(
        `SELECT limits->>'maxCostMicros' AS cap, review_of_run_id::text AS review_of, effective_tools AS tools FROM agent_runs WHERE id = $1`,
        [x.childRunId],
      );
      expect(row).toMatchObject({ cap: String(x.reservedMicros), review_of: parent.id });
      expect(row!.tools.every((tool) => tool === 'task_details')).toBe(true);
    }
    // A second delivery creates nothing new.
    await q('SELECT * FROM auth.claim_mandate_handoffs(20, 120)');
    expect(
      await q('SELECT id FROM run_handoffs WHERE parent_run_id = $1', [parent.id]),
    ).toHaveLength(3);
  }, 120_000);

  it('wakes the work once when the review reports findings: one follow-up under current authority with the findings as feedback', async () => {
    const t = await task('Wake on findings');
    const m = await approve(t, {
      permittedOperations: ['implement', 'request_review', 'address_findings'],
    });
    const parent = AgentRun.parse((await startUnder(t, m.id).expect(202)).body);
    answer = () => ({
      content: JSON.stringify({
        findings: [{ severity: 'high', path: 'src/total.js', line: 1, message: 'Tax is missing.' }],
      }),
    });
    await published(parent.id, t);
    const settled = await handoffSettled(m.id);
    const child = settled.handoffs[0]!.childRunId!;
    // The follow-up's answer: done.
    await waitForRun(alice, tenant, child, (r) => !['queued', 'running'].includes(r.state), 60_000);
    answer = () => ({ content: 'Added tax.' });
    // Deliver the wake twice: one follow-up.
    await settle();
    await settle();
    const after = await mandate(m.id);
    expect(after.wakes).toHaveLength(1);
    expect(after.wakes[0]).toMatchObject({ parentRunId: parent.id, state: 'started' });
    const followup = after.wakes[0]!.followupRunId!;
    expect(after.runs.filter((x) => x.role === 'implementer')).toHaveLength(2);
    const [row] = await q<{ feedback: string; mandate: string; cap: string; initiated_by: string }>(
      `SELECT tr.reason AS feedback, r.mandate_id::text AS mandate, r.limits->>'maxCostMicros' AS cap, r.initiated_by::text
         FROM agent_runs r JOIN task_transitions tr ON tr.id = r.feedback_transition_id WHERE r.id = $1`,
      [followup],
    );
    expect(row!.feedback).toMatch(/Tax is missing/);
    expect(row!.mandate).toBe(m.id);
    expect(Number(row!.cap)).toBeLessThanOrEqual(600_000);
    const [tr] = await q<{ actor_type: string; actor_id: string }>(
      `SELECT actor_type, actor_id::text FROM task_transitions WHERE task_id = $1 AND from_state = 'in_review' AND to_state = 'ready'`,
      [t],
    );
    expect(tr).toEqual({ actor_type: 'agent', actor_id: ids.reviewer });
    const done = await waitForRun(
      alice,
      tenant,
      followup,
      (r) => !['queued', 'running'].includes(r.state),
      60_000,
    );
    expect(done.state).toBe('succeeded');
    // No third implementing run, however often the job runs.
    await settle();
    expect((await mandate(m.id)).runs.filter((x) => x.role === 'implementer')).toHaveLength(2);
  }, 180_000);

  it('a late review result cannot reopen work a person already decided', async () => {
    const t = await task('Late result');
    const m = await approve(t, {
      permittedOperations: ['implement', 'request_review', 'address_findings'],
    });
    const parent = AgentRun.parse((await startUnder(t, m.id).expect(202)).body);
    answer = () => ({
      content: JSON.stringify({
        findings: [{ severity: 'low', message: 'Naming could be clearer.' }],
      }),
    });
    await published(parent.id, t);
    const settled = await handoffSettled(m.id);
    await waitForRun(
      alice,
      tenant,
      settled.handoffs[0]!.childRunId!,
      (r) => !['queued', 'running'].includes(r.state),
      60_000,
    );
    // A person accepted the task before the platform acted on the findings.
    await q(`UPDATE tasks SET state = 'accepted' WHERE id = $1`, [t]);
    await settle();
    const after = await mandate(m.id);
    expect(after.wakes[0]).toMatchObject({ state: 'refused', followupRunId: null });
    expect(after.wakes[0]!.refusedReason).toMatch(/no longer waiting for review/);
    expect(after.runs.filter((x) => x.role === 'implementer')).toHaveLength(1);
    expect(await q(`SELECT state FROM tasks WHERE id = $1`, [t])).toEqual([{ state: 'accepted' }]);
    // The findings stay inspectable.
    const reviews = RunReviewList.parse(
      (await alice.get(`/v1/agent-runs/${parent.id}/reviews`, h).expect(200)).body,
    );
    expect(reviews.items[0]!.findings).toHaveLength(1);
  }, 120_000);

  it('refuses expired, mismatched and foreign use; only the sponsor or an owner/admin revokes, with a fresh version', async () => {
    const t = await task('Refusals');
    const m = await approve(t);
    const wrongAgent = await startUnder(t, m.id, ids.other);
    expect([wrongAgent.status, wrongAgent.body.code]).toEqual([409, 'mandate_unavailable']);
    const other = await task('Other task');
    const wrongTask = await startUnder(other, m.id);
    expect([wrongTask.status, wrongTask.body.code]).toEqual([409, 'mandate_unavailable']);
    // Expired (time is arranged; terms cannot be edited, so the clock is moved for this row only).
    await q(`ALTER TABLE run_mandates DISABLE TRIGGER run_mandates_guard`);
    await q(
      `UPDATE run_mandates SET expires_at = created_at + interval '1 millisecond' WHERE id = $1`,
      [m.id],
    );
    await q(`ALTER TABLE run_mandates ENABLE TRIGGER run_mandates_guard`);
    expect((await mandate(m.id)).status).toBe('expired');
    const expired = await startUnder(t, m.id);
    expect([expired.status, expired.body.code]).toEqual([409, 'mandate_unavailable']);

    const fresh = await approve(t);
    await carol
      .post(`/v1/tasks/${t}/mandates`, terms(), { ...h, 'Idempotency-Key': randomUUID() })
      .expect(403);
    await bob.get(`/v1/mandates/${fresh.id}`, bh).expect(404);
    await bob
      .post(`/v1/mandates/${fresh.id}/revoke`, { reason: 'x' }, { ...bh, 'If-Match': '"1"' })
      .expect(404);
    await alice.post(`/v1/mandates/${fresh.id}/revoke`, { reason: 'x' }, h).expect(428);
    await alice
      .post(`/v1/mandates/${fresh.id}/revoke`, { reason: 'x' }, { ...h, 'If-Match': '"9"' })
      .expect(412);
    await alice
      .post(`/v1/tasks/${t}/mandates`, terms({ reviewerAgentId: ids.builder }), {
        ...h,
        'Idempotency-Key': randomUUID(),
      })
      .expect(400);
    await alice
      .post(`/v1/tasks/${t}/mandates`, terms({ reviewShareMicros: 900_000 }), {
        ...h,
        'Idempotency-Key': randomUUID(),
      })
      .expect(400);
    const r = RunMandate.parse(
      (
        await alice
          .post(`/v1/mandates/${fresh.id}/revoke`, { reason: 'Done' }, { ...h, 'If-Match': '"1"' })
          .expect(200)
      ).body,
    );
    expect(r).toMatchObject({ status: 'revoked', revokedReason: 'Done', version: 2 });
    const twice = await alice.post(
      `/v1/mandates/${fresh.id}/revoke`,
      { reason: 'Again' },
      { ...h, 'If-Match': '"2"' },
    );
    expect([twice.status, twice.body.code]).toEqual([409, 'mandate_unavailable']);
    // Terms are immutable even to the owner role.
    await expect(
      db.su.query(`UPDATE run_mandates SET budget_micros = 1 WHERE id = $1`, [fresh.id]),
    ).rejects.toThrow();
  });

  it('a connector granted after approval is not covered: the start is refused until a new mandate names it (ADR-0210)', async () => {
    const t = await task('Connector consent');
    const worker = await agent('connector-builder');
    const m = await approve(t, { agentId: worker });
    expect(m.connectorTools).toEqual([]);
    // Granted after the sponsor approved (arranged directly; the grant route is tested elsewhere).
    await q(`UPDATE agents SET allowed_tools = allowed_tools || '{http:orders}' WHERE id = $1`, [
      worker,
    ]);
    const refused = await startUnder(t, m.id, worker);
    expect([refused.status, refused.body.code]).toEqual([409, 'mandate_change_requires_consent']);
    expect(refused.body.detail).toMatch(/http:orders/);
    expect(await q('SELECT 1 FROM agent_runs WHERE mandate_id = $1', [m.id])).toEqual([]);
    // A renewal cannot carry it either: the covered connectors are part of the immutable terms.
    await expect(
      db.su.query(`UPDATE run_mandates SET connector_tools = '{http:orders}' WHERE id = $1`, [
        m.id,
      ]),
    ).rejects.toThrow();
    // New consent names it, from the agent, not from the request.
    const preview = RunMandatePreview.parse(
      (
        await alice
          .post(`/v1/tasks/${t}/mandates/preview`, terms({ agentId: worker }), h)
          .expect(200)
      ).body,
    );
    expect(preview.summary.lines.join(' ')).toMatch(/may use these connectors: http:orders/);
    const renewed = await approve(t, { agentId: worker });
    expect(renewed.connectorTools).toEqual(['http:orders']);
    await startUnder(t, renewed.id, worker).expect(202);
  });
});
