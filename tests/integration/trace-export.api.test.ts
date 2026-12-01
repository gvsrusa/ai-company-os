import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  CompanyAdmission,
  ExecutionPolicy,
  InvitationCreated,
  RunTrace,
  WorkerPoolIssued,
  WorkerPoolJob,
} from '@aicos/contracts';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient, type TestUser } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0200: the trusted trace span outbox. Spans are written by the database in the transaction
 * of each decision (run admission, start, effect authorization, cancellation, company pause, pool
 * lease phases, the run's end), so a company pause during a collector outage still commits; the
 * operator sees the export gap on /metrics and in the run's trace; when the collector returns the
 * original spans are exported exactly once with their stored ids. Each span names its observer;
 * a private worker's claim is `worker_reported`. A caller's traceparent / X-Request-Id is only a
 * link. Exported payloads carry no prompt, output, reason or credential text. Workers and the API
 * role cannot write, change or delete spans. Real PostgreSQL with RLS, Keycloak, Temporal and the
 * Rust hosted worker; only the model and the OTLP collector are stand-ins.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let otherTenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let agentId: string;
const VERSION = PRIVATE_WORKER_REQUIRED;

const SECRET_INSTRUCTIONS = 'Use the passphrase swordfish-7731 whenever you answer.';
const SECRET_DESCRIPTION = 'Private brief: acquire competitor zebra-quartz.';
const PAUSE_REASON = 'Investigating spend on account kiwi-mango';
const MODEL_OUTPUT = 'final answer pomegranate-42';

// ---- A tiny OTLP/HTTP collector: 503 while down, 200 while up; records every request.
type Received = { status: number; body: OtlpBody };
type OtlpSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  attributes: { key: string; value: Record<string, unknown> }[];
  links: { traceId: string; spanId: string }[];
};
type OtlpBody = { resourceSpans: { scopeSpans: { spans: OtlpSpan[] }[] }[] };
const collector = {
  up: false,
  received: [] as Received[],
  raw: [] as string[],
  server: undefined as Server | undefined,
  url: '',
};
const accepted = () =>
  collector.received
    .filter((r) => r.status === 200)
    .flatMap((r) => r.body.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((s) => s.spans)));
const refusedRequests = () => collector.received.filter((r) => r.status !== 200).length;
const attr = (s: OtlpSpan, key: string) => {
  const v = s.attributes.find((a) => a.key === key)?.value;
  return v ? Object.values(v)[0] : undefined;
};

let mode: 'pause' | 'cancel' = 'pause';
const model = new ScriptedModel((_s, messages) => {
  const msgs = messages as { role: string }[];
  const answered = msgs.some((m) => m.role === 'tool');
  if (mode === 'pause') {
    // The first call is authorized, then takes a while; the pause lands during it.
    return msgs.every((m) => m.role !== 'assistant')
      ? {
          toolCalls: [{ id: 'td', name: 'task_details', arguments: {} }],
          promptTokens: 10,
          completionTokens: 10,
          delayMs: 4000,
        }
      : { content: MODEL_OUTPUT, promptTokens: 10, completionTokens: 10 };
  }
  // cancel: the tool is authorized at once; the next call is slow and the run is cancelled.
  return answered
    ? { content: MODEL_OUTPUT, promptTokens: 10, completionTokens: 10, delayMs: 5000 }
    : {
        toolCalls: [{ id: 'td', name: 'task_details', arguments: {} }],
        promptTokens: 10,
        completionTokens: 10,
      };
});
const taskQueue = `test-trace-export-${randomUUID()}`;
const ifm = (v: number | string) => ({ ...h, 'If-Match': `"${v}"` });
const q = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []) =>
  (await db.su.query<T>(text, values)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, f: () => Promise<T | undefined | false>, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}
const trace = async (runId: string, user: TestUser = 'alice@alpha.test') =>
  RunTrace.parse(
    (await (await api.as(user)).get(`/v1/agent-runs/${runId}/trace`, h).expect(200)).body,
  );
const metrics = async () => (await fetch(api.managementUrl + '/metrics')).text();
const sample = (text: string, series: string) => {
  const line = text.split('\n').find((l) => l.startsWith(series + ' '));
  return line === undefined ? undefined : Number(line.slice(series.length + 1));
};
const admission = async () =>
  CompanyAdmission.parse(
    (await alice.get(`/v1/companies/${p.company}/admission`, h).expect(200)).body,
  );
const decide = (paused: boolean, v: number, headers: Record<string, string> = {}) =>
  alice.put(
    `/v1/companies/${p.company}/admission`,
    { paused, reason: paused ? PAUSE_REASON : 'Resolved' },
    { ...ifm(v), ...headers },
  );
async function task(title: string) {
  const id = (
    await alice
      .post(
        `/v1/projects/${p.commerceProject}/tasks`,
        { title, description: SECRET_DESCRIPTION },
        h,
      )
      .expect(201)
  ).body.id as string;
  await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}
const modelEvents = async (runId: string, type: string) =>
  (
    await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND type = $2',
      [runId, type],
    )
  )[0]!.n;
const allSpans = (t: ReturnType<typeof RunTrace.parse>) => [
  ...t.runs.flatMap((r) => r.spans),
  ...t.companyDecisions,
];

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  collector.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const status = collector.up ? 200 : 503;
      collector.raw.push(text);
      collector.received.push({ status, body: JSON.parse(text) as OtlpBody });
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 200 ? '{}' : '{"message":"collector unavailable"}');
    });
  });
  await new Promise<void>((r) => collector.server!.listen(0, '127.0.0.1', r));
  collector.url = `http://127.0.0.1:${(collector.server.address() as AddressInfo).port}`;
  db = await createTestDatabase();
  api = await startRustApi(db, {
    taskQueue,
    env: {
      OTEL_EXPORTER_OTLP_ENDPOINT: collector.url,
      TRACE_EXPORT_POLL_MS: '200',
      TRACE_EXPORT_BACKOFF_MS: '100',
      TRACE_EXPORT_BACKOFF_MAX_MS: '400',
      TRACE_EXPORT_GAP_ALERT_SECONDS: '1',
      WORKER_POOLS_ENABLED: 'true',
    },
  });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  const carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'trace-export');
  h = { 'X-Tenant-Id': tenant };
  otherTenant = await createTenant(bob, 'trace-export-other');
  bh = { 'X-Tenant-Id': otherTenant };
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
        allowedTools: cur.allowedTools,
        allowedModelRoutes: ['test:scripted'],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 120,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  agentId = (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'tracer',
          name: 'tracer',
          roleTitle: 'Engineer',
          instructions: SECRET_INSTRUCTIONS,
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
  await new Promise((r) => collector.server?.close(r));
});

describe('trusted trace span outbox (ADR-0200)', () => {
  let pausedRun: string;

  it('a company pause during a collector outage commits; the gap is visible; backfill exports the original spans once', async () => {
    collector.up = false;
    mode = 'pause';
    const callerTrace = 'ab'.repeat(16);
    const callerSpan = 'cd'.repeat(8);
    const requestId = randomUUID();
    const taskId = await task('Traced run');
    const started = await alice.post(
      `/v1/tasks/${taskId}/runs`,
      { agentId },
      { ...h, traceparent: `00-${callerTrace}-${callerSpan}-01`, 'X-Request-Id': requestId },
    );
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const runId = AgentRun.parse(started.body).id;
    pausedRun = runId;
    await until('model reservation', async () => (await modelEvents(runId, 'MODEL_REQUESTED')) > 0);

    // The stop commits while the collector refuses everything. The caller also claims to be
    // the run's root span; that is only recorded as a caller link on the decision's span.
    const runTraceId = (await trace(runId)).traceId;
    const rootSpan = (
      await q<{ s: string }>(`SELECT left(md5('aicos-span:run:' || $1::text), 16) AS s`, [runId])
    )[0]!.s;
    const v = (await admission()).generation;
    await decide(true, v, { traceparent: `00-${runTraceId}-${rootSpan}-01` }).expect(200);
    expect(
      await q(`SELECT 1 FROM company_admission_decisions WHERE company_id = $1 AND paused`, [
        p.company,
      ]),
    ).toHaveLength(1);
    const done = await waitForRun(
      alice,
      tenant,
      runId,
      (r) => !['queued', 'running'].includes(r.state),
      60_000,
    );
    expect(done.state).toBe('failed');
    await until('a refused export attempt', async () => refusedRequests() > 0);

    // The operator sees the gap: in the run's trace and on /metrics.
    const t = await until('the run span', async () => {
      const x = await trace(runId);
      return x.runs[0]!.spans.some((s) => s.name === 'agent_run') && x;
    });
    expect(t.runId).toBe(runId);
    expect(t.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(t.traceId).not.toBe(callerTrace);
    expect(t.traceId).not.toBe(requestId.replaceAll('-', ''));
    const spans = t.runs[0]!.spans;
    const by = (name: string) => spans.find((s) => s.name === name)!;
    expect(spans.map((s) => [s.name, s.observer])).toEqual(
      expect.arrayContaining([
        ['run.admitted', 'api'],
        ['run.started', 'hosted_worker'],
        ['agent_run', 'hosted_worker'],
      ]),
    );
    // No tool authorization passed the fence after the pause.
    expect(spans.filter((s) => s.name === 'effect.authorized')).toEqual([]);
    const root = by('agent_run');
    expect(root.spanId).toBe(rootSpan);
    expect(root.parentSpanId).toBeNull();
    expect(root.status).toBe('error');
    expect(root.attributes).toMatchObject({
      'aicos.refusal': 'company_paused',
      'aicos.run.state': 'failed',
      'aicos.correlation_id': requestId,
    });
    for (const s of spans) {
      expect(s.traceId).toBe(t.traceId);
      if (s !== root) expect(s.parentSpanId).toBe(root.spanId);
    }
    // The caller's traceparent and request id: a link and an attribute, nothing more.
    const admitted = by('run.admitted');
    expect(admitted.links).toEqual([
      { traceId: callerTrace, spanId: callerSpan, source: 'caller' },
    ]);
    expect(admitted.attributes['aicos.caller_request_id']).toBe(requestId);
    expect(t.companyDecisions.map((s) => [s.name, s.observer])).toEqual([
      ['company.paused', 'api'],
    ]);
    const pause = t.companyDecisions[0]!;
    expect(pause.traceId).not.toBe(t.traceId);
    expect(pause.spanId).not.toBe(rootSpan);
    expect(pause.links).toEqual([{ traceId: t.traceId, spanId: rootSpan, source: 'caller' }]);
    expect(pause.attributes).toEqual({
      'aicos.company.generation': v + 1,
      'aicos.company.paused': true,
    });
    // The run's end links the pause that refused it.
    expect(root.links).toContainEqual({
      traceId: pause.traceId,
      spanId: pause.spanId,
      source: 'platform',
    });
    for (const s of allSpans(t)) {
      expect(s.export.state).toBe('pending');
      expect(s.export.exportedAt).toBeNull();
    }
    expect(t.export.pending).toBe(allSpans(t).length);
    expect(t.export.oldestPendingAt).not.toBeNull();
    const failed = await until('a failed attempt on the stored spans', async () => {
      const x = await trace(runId);
      return allSpans(x).some((s) => s.export.attempts > 0) && x;
    });
    expect(allSpans(failed).find((s) => s.export.attempts > 0)!.export.lastError).toBe('http_503');
    await sleep(1100);
    const m = await metrics();
    expect(sample(m, 'aicos_trace_export_configured')).toBe(1);
    expect(sample(m, 'aicos_trace_export_pending_spans')).toBeGreaterThanOrEqual(
      allSpans(t).length,
    );
    expect(sample(m, 'aicos_trace_export_failing_spans')).toBeGreaterThan(0);
    expect(sample(m, 'aicos_trace_export_oldest_pending_age_seconds')).toBeGreaterThanOrEqual(1);
    expect(sample(m, 'aicos_trace_export_gap_alert')).toBe(1);
    expect(sample(m, 'aicos_trace_export_failed_requests_total')).toBeGreaterThan(0);
    expect(m).not.toContain(runId);
    expect(m).not.toContain(tenant);
    expect(accepted()).toEqual([]);

    // The collector comes back after the API restarts: backfill from the database alone.
    await api.restart();
    collector.up = true;
    const after = await until(
      'backfill',
      async () => {
        const x = await trace(runId);
        return x.export.pending === 0 && x;
      },
      30_000,
    );
    const ids = allSpans(t).map((s) => s.spanId);
    expect(allSpans(after).map((s) => s.spanId)).toEqual(ids);
    for (const s of allSpans(after)) {
      expect(s.export.state).toBe('exported');
      expect(s.export.exportedAt).not.toBeNull();
    }
    expect(after.export).toMatchObject({ pending: 0, oldestPendingAt: null });
    // Several more export passes: nothing is sent twice.
    await sleep(1500);
    const got = accepted();
    for (const s of allSpans(t)) {
      const copies = got.filter((x) => x.spanId === s.spanId);
      expect(copies, s.name).toHaveLength(1);
      expect(copies[0]!.traceId).toBe(s.traceId);
      expect(copies[0]!.name).toBe(s.name);
      expect(copies[0]!.parentSpanId ?? null).toBe(s.parentSpanId);
      expect(attr(copies[0]!, 'aicos.observer')).toBe(s.observer);
      expect(attr(copies[0]!, 'aicos.tenant_id')).toBe(tenant);
    }
    const rootOut = got.find((x) => x.spanId === rootSpan)!;
    expect(attr(rootOut, 'aicos.refusal')).toBe('company_paused');
    expect(rootOut.links.map((l) => l.spanId)).toContain(pause.spanId);
    const m2 = await metrics();
    expect(sample(m2, 'aicos_trace_export_gap_alert')).toBe(0);
    expect(sample(m2, 'aicos_trace_export_pending_spans')).toBe(0);
    expect(sample(m2, 'aicos_trace_export_exported_spans_total')).toBeGreaterThanOrEqual(
      ids.length,
    );
    await decide(false, v + 1).expect(200);
  }, 180_000);

  it('exported payloads carry no prompt, output, reason, credential or other-tenant text', async () => {
    collector.up = true;
    // Another tenant's activity is exported under its own tenant id only.
    const everything = collector.raw.join('\n');
    for (const secret of [
      SECRET_INSTRUCTIONS,
      'swordfish',
      SECRET_DESCRIPTION,
      'zebra-quartz',
      PAUSE_REASON,
      'kiwi-mango',
      MODEL_OUTPUT,
      'pomegranate',
      'Bearer',
      'eyJ', // a JWT
    ]) {
      expect(everything).not.toContain(secret);
    }
    const allowed = new Set([
      'aicos.observer',
      'aicos.effect_id',
      'aicos.tenant_id',
      'aicos.company_id',
      'aicos.run_id',
      'aicos.run.kind',
      'aicos.run.state',
      'aicos.run.outcome',
      'aicos.run.execution_route',
      'aicos.refusal',
      'aicos.correlation_id',
      'aicos.caller_request_id',
      'aicos.effect.kind',
      'aicos.effect.name',
      'aicos.effect.seq',
      'aicos.company.generation',
      'aicos.company.paused',
      'aicos.job.id',
      'aicos.job.kind',
      'aicos.job.attempt',
      'aicos.job.detail',
      'aicos.job.polls',
      'aicos.job.duration_ms',
      'aicos.job.worker_reported_at',
      'aicos.approval.action',
      'aicos.approval.status',
      'aicos.publication.outcome',
      'aicos.publication.authorization_seq',
      // ADR-0209
      'aicos.model.route',
      'aicos.model.step',
      'aicos.model.attempt',
      'aicos.spend.state',
      'aicos.spend.reserved_micros',
      'aicos.outcome.state',
      'aicos.outcome.workflow_status',
      'aicos.outcome.checks',
      'aicos.handoff.role',
      'aicos.handoff.state',
      'aicos.handoff.reserved_micros',
    ]);
    const runSpans = accepted().filter((s) => attr(s, 'aicos.run_id') === pausedRun);
    expect(runSpans.length).toBeGreaterThan(0);
    for (const s of accepted()) {
      for (const a of s.attributes) expect(allowed.has(a.key), a.key).toBe(true);
      if (attr(s, 'aicos.tenant_id') === tenant) {
        expect(JSON.stringify(s)).not.toContain(otherTenant);
      }
    }
    // The database refuses free text and unknown keys in attributes, even from a superuser.
    for (const attributes of [
      '{"aicos.refusal":"the prompt said: hello world"}',
      '{"prompt":"x"}',
    ]) {
      await expect(
        q(
          `INSERT INTO trace_spans (tenant_id, company_id, effect_id, trace_id, span_id, name, observer,
             status, started_at, ended_at, attributes, links)
           VALUES ($1, $2, 'run:x', repeat('a', 32), repeat('b', 16), 'agent_run', 'api', 'ok',
             now(), now(), $3::jsonb, '[]')`,
          [tenant, p.company, attributes],
        ),
      ).rejects.toThrow(/check constraint/);
    }
  });

  it('a cancellation and an authorized tool: who observed each, in one trace', async () => {
    mode = 'cancel';
    try {
      const taskId = await task('Cancelled run');
      const run = (await alice.post(`/v1/tasks/${taskId}/runs`, { agentId }, h).expect(202))
        .body as { id: string };
      await until('the tool authorization', async () =>
        (
          await q(`SELECT 1 FROM run_effect_authorizations WHERE run_id = $1 AND kind = 'tool'`, [
            run.id,
          ])
        ).length > 0
          ? true
          : undefined,
      );
      await until(
        'the second model call',
        async () => (await modelEvents(run.id, 'MODEL_REQUESTED')) > 1,
      );
      const r = await alice.post(`/v1/agent-runs/${run.id}/cancel`, {}, h);
      expect([200, 202]).toContain(r.status);
      await waitForRun(
        alice,
        tenant,
        run.id,
        (x) => !['queued', 'running'].includes(x.state),
        60_000,
      );
      const t = await until('the run span', async () => {
        const x = await trace(run.id);
        return x.runs[0]!.spans.some((s) => s.name === 'agent_run') && x;
      });
      const spans = t.runs[0]!.spans;
      const effect = spans.find((s) => s.name === 'effect.authorized')!;
      expect(effect).toMatchObject({ observer: 'hosted_worker', status: 'ok' });
      expect(effect.attributes).toMatchObject({
        'aicos.effect.kind': 'tool',
        'aicos.effect.name': 'task_details',
      });
      expect(effect.effectId).toMatch(/^effect:[0-9a-f-]{36}$/);
      const cancel = spans.find((s) => s.name === 'run.cancel_requested')!;
      expect(cancel.observer).toBe('api');
      const root = spans.find((s) => s.name === 'agent_run')!;
      expect(Date.parse(root.endedAt)).toBeGreaterThanOrEqual(Date.parse(cancel.startedAt));
      expect(t.companyDecisions).toEqual([]);
      // Exported once each.
      await until('export', async () => (await trace(run.id)).export.pending === 0);
      for (const s of spans) {
        expect(accepted().filter((x) => x.spanId === s.spanId)).toHaveLength(1);
      }
    } finally {
      mode = 'pause';
    }
  }, 120_000);

  it('private pool lease phases: pool_api and worker_reported observers, the worker clock kept apart', async () => {
    const issued = WorkerPoolIssued.parse(
      (
        await alice
          .post(`/v1/companies/${p.company}/worker-pools`, { name: 'traced' }, h)
          .expect(201)
      ).body,
    );
    const token = issued.token ?? '';
    const pool = (path: string, body: object) =>
      api.anon.post(path, body).set('Authorization', `Bearer ${token}`);
    await pool('/v1/worker-pools/heartbeat', { version: VERSION }).expect(200);
    // A run that stays queued (no worker polls this queue); its job is placed as the platform
    // worker would place it.
    const idle = await startRustApi(db, { env: { WORKER_POOLS_ENABLED: 'true' } });
    let runId: string;
    try {
      const a = await idle.as('alice@alpha.test');
      const pooled = (
        await a
          .post(
            `/v1/companies/${p.company}/agents`,
            {
              slug: 'traced-pool',
              name: 'traced-pool',
              roleTitle: 'Engineer',
              instructions: 'Work.',
              allowedTools: ['task_details'],
              modelRoutes: ['test:scripted'],
              workerPoolId: issued.id,
            },
            h,
          )
          .expect(201)
      ).body.id as string;
      const taskId = await task('Pooled run');
      runId = AgentRun.parse(
        (await a.post(`/v1/tasks/${taskId}/runs`, { agentId: pooled }, h).expect(202)).body,
      ).id;
    } finally {
      await idle.close();
    }
    const [placed] = await q<{ id: string }>(
      `INSERT INTO pool_jobs (tenant_id, company_id, pool_id, run_id, seq, kind, input)
       VALUES ($1, $2, $3, $4, 40, 'publish', '{}'::jsonb) RETURNING id`,
      [tenant, p.company, issued.id, runId],
    );
    const leased = WorkerPoolJob.parse(
      (await pool('/v1/worker-pools/jobs/lease', { version: VERSION, waitSeconds: 0 }).expect(200))
        .body,
    );
    expect(leased.jobId).toBe(placed!.id);
    const claimed = '2020-01-01T00:00:00.000Z';
    await pool(`/v1/worker-pools/jobs/${leased.jobId}/stopped`, {
      leaseId: leased.leaseId,
      reason: 'lease_expired',
      confirmedLeaseExpiresAt: claimed,
      mutations: [],
      version: VERSION,
    }).expect(200);
    const t = await trace(runId);
    // A lease span starts when the job began waiting (its pickup wait), so it may sort with the
    // queued span; recording order is what the platform saw.
    const jobSpans = t.runs[0]!.spans.filter((s) => s.name.startsWith('pool_job.')).sort(
      (a, b) => Date.parse(a.recordedAt) - Date.parse(b.recordedAt),
    );
    expect(jobSpans.map((s) => [s.name, s.observer])).toEqual([
      ['pool_job.queued', 'database'],
      ['pool_job.leased', 'pool_api'],
      ['pool_job.worker_stopped', 'worker_reported'],
    ]);
    const leasedSpan = jobSpans[1]!;
    expect(Date.parse(leasedSpan.endedAt)).toBeGreaterThanOrEqual(Date.parse(leasedSpan.startedAt));
    expect(leasedSpan.attributes['aicos.job.duration_ms']).toBeGreaterThanOrEqual(0);
    const stop = jobSpans[2]!;
    expect(stop.attributes['aicos.job.worker_reported_at']).toBe(claimed);
    expect(Date.parse(stop.startedAt)).not.toBe(Date.parse(claimed));
    for (const s of jobSpans) {
      expect(s.attributes['aicos.job.id']).toBe(leased.jobId);
      expect(s.parentSpanId).toBe(
        t.runs[0]!.spans.find((x) => x.name === 'run.admitted')!.parentSpanId,
      );
    }
    // The pool token appears nowhere in what is stored or exported.
    await until('export', async () => (await trace(runId)).export.pending === 0);
    expect(collector.raw.join('\n')).not.toContain(token);
    expect(JSON.stringify(await trace(runId))).not.toContain(leased.leaseId);
  }, 120_000);

  it('auditors read; other tenants do not; nobody but the database writes, changes or deletes spans', async () => {
    const t = await trace(pausedRun);
    expect(await trace(pausedRun, 'carol@alpha.test')).toEqual(t);
    await bob.get(`/v1/agent-runs/${pausedRun}/trace`, bh).expect(404);
    const cross = await bob.get(`/v1/agent-runs/${pausedRun}/trace`, h);
    expect([403, 404]).toContain(cross.status);
    await alice.get(`/v1/agent-runs/${randomUUID()}/trace`, h).expect(404);
    await alice.get(`/v1/agent-runs/not-a-uuid/trace`, h).expect(400);

    const [span] = await q<{ id: string; tenant_id: string; company_id: string }>(
      `SELECT id::text, tenant_id, company_id FROM trace_spans WHERE run_id = $1 LIMIT 1`,
      [pausedRun],
    );
    // The run-bound worker: no access at all, whatever it sets.
    const wk = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await wk.connect();
    try {
      for (const sql of [
        `SELECT 1 FROM trace_spans`,
        `UPDATE trace_spans SET observer = 'api'`,
        `DELETE FROM trace_spans`,
        `INSERT INTO trace_spans (tenant_id) VALUES ('${tenant}')`,
        `SELECT auth.trace_export_settle(ARRAY['${tenant}']::uuid[], ARRAY[${span!.id}]::bigint[], NULL)`,
        `SELECT * FROM auth.trace_export_claim(10)`,
      ]) {
        await wk.query('BEGIN');
        await wk.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
                  set_config('app.definer', 'trace-spans', true)`,
          [tenant, pausedRun],
        );
        await expect(wk.query(sql), sql).rejects.toThrow(/permission denied/);
        await wk.query('ROLLBACK');
      }
    } finally {
      await wk.end();
    }
    // The API role reads its tenant's spans only through RLS and cannot write them.
    const rt = new pg.Client({ connectionString: db.runtimeUrl });
    await rt.connect();
    try {
      for (const sql of [
        `UPDATE trace_spans SET observer = 'api'`,
        `DELETE FROM trace_spans`,
        `INSERT INTO trace_spans (tenant_id) VALUES ('${tenant}')`,
      ]) {
        await rt.query('BEGIN');
        await rt.query(`SELECT set_config('app.definer', 'trace-spans-export', true)`);
        await expect(rt.query(sql), sql).rejects.toThrow(/permission denied/);
        await rt.query('ROLLBACK');
      }
      // Without a tenant context it sees nothing.
      expect((await rt.query('SELECT count(*)::int AS n FROM trace_spans')).rows[0].n).toBe(0);
      // Settling an already exported span changes nothing.
      expect(
        (
          await rt.query(
            `SELECT auth.trace_export_settle(ARRAY[$1]::uuid[], ARRAY[$2]::bigint[], 'connect') AS n`,
            [span!.tenant_id, span!.id],
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      await rt.end();
    }
    // Even the database superuser cannot rewrite, re-open or delete a span.
    await expect(
      q(`UPDATE trace_spans SET observer = 'api' WHERE id = $1`, [span!.id]),
    ).rejects.toThrow(/immutable/);
    await expect(q(`DELETE FROM trace_spans WHERE id = $1`, [span!.id])).rejects.toThrow(
      /immutable/,
    );
    const su = new pg.Client({ connectionString: db.superUrl });
    await su.connect();
    try {
      await su.query('BEGIN');
      await su.query(`SELECT set_config('app.definer', 'trace-spans-export', true)`);
      await expect(
        su.query(`UPDATE trace_spans SET exported_at = NULL WHERE id = $1`, [span!.id]),
      ).rejects.toThrow(/immutable/);
      await su.query('ROLLBACK');
    } finally {
      await su.end();
    }
    expect(await trace(pausedRun)).toEqual(t);
  });
});
