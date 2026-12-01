import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CompanyAdmission, ExecutionPolicy, StopReport } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0202 / tasks 5b, R12: the platform operator's deployment-wide stop. Only the operator's
 * owner credential can stop or resume; tenant roles cannot read the decisions or call the
 * functions. While stopped, new runs in every tenant are refused and a running run stops at its
 * next effect; reads continue and the stop report says what is stopped and what is unresolved.
 * Real PostgreSQL with RLS, Keycloak, Temporal and the Rust workflows.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient;
let bob: ApiClient;
const sides: { h: Record<string, string>; p: Portfolio; agent: string; tenant: string }[] = [];
const queue = `fleet-${randomUUID()}`;
let slow = false;
const model = new ScriptedModel((_s, messages) =>
  slow && (messages as { role: string }[]).every((m) => m.role !== 'assistant')
    ? {
        toolCalls: [{ id: 'td', name: 'task_details', arguments: {} }],
        delayMs: 4000,
        promptTokens: 1,
        completionTokens: 1,
      }
    : { content: 'done', promptTokens: 1, completionTokens: 1 },
);
const fleet = (cmd: 'fleet-stop' | 'fleet-resume', reason: string) =>
  runNativeJob(db.runtimeUrl, [cmd, reason], {
    DATABASE_OWNER_URL: db.ownerUrl,
    AICOS_OPERATOR: 'test-operator',
    AICOS_API_BIN: process.env.AICOS_API_BIN ?? '',
  });

async function side(who: ApiClient, slug: string) {
  const tenant = await createTenant(who, slug);
  const h = { 'X-Tenant-Id': tenant };
  const p = await seedPortfolio(who, tenant);
  const cur = ExecutionPolicy.parse(
    (await who.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await who
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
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
  const agent = (
    await who
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'worker',
          name: 'Worker',
          roleTitle: 'Engineer',
          instructions: 'Work.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
  return { h, p, agent, tenant };
}
async function start(i: number, who: ApiClient) {
  const s = sides[i]!;
  const task = (
    await who
      .post(
        `/v1/projects/${s.p.commerceProject}/tasks`,
        { title: `Work ${randomUUID().slice(0, 6)}` },
        s.h,
      )
      .expect(201)
  ).body.id as string;
  await db.su.query(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [task]);
  return who.post(
    `/v1/tasks/${task}/runs`,
    { agentId: s.agent },
    { ...s.h, 'Idempotency-Key': randomUUID() },
  );
}

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue: queue });
  worker = await startTestWorker(db, queue, () => model);
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  sides.push(await side(alice, 'fleet-a'), await side(bob, 'fleet-b'));
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('fleet stop (ADR-0202)', () => {
  it('only the operator credential can stop or read decisions; tenants cannot', async () => {
    const runtime = new pg.Client({ connectionString: db.runtimeUrl });
    await runtime.connect();
    try {
      await expect(runtime.query(`SELECT ops.fleet_stop('x','y')`)).rejects.toThrow(
        /permission denied/,
      );
      await expect(runtime.query(`SELECT * FROM platform_stop_decisions`)).rejects.toThrow(
        /permission denied/,
      );
      await expect(
        runtime.query(
          `INSERT INTO platform_stop_decisions (generation, stopped, reason, operator) VALUES (1, true, 'x', 'y')`,
        ),
      ).rejects.toThrow(/permission denied/);
      const state = await runtime.query(`SELECT stopped FROM platform_stop_state()`);
      expect(state.rows).toEqual([{ stopped: false }]);
    } finally {
      await runtime.end();
    }
    await expect(fleet('fleet-resume', 'nothing to resume')).rejects.toThrow(/fleet_unchanged/);
  });

  it('stops new runs in every tenant and running work at its next effect; resume needs the operator', async () => {
    slow = true;
    const first = await start(0, alice);
    expect(first.status).toBe(202);
    const running = first.body as { id: string };
    await waitForRun(alice, sides[0]!.tenant, running.id, (r) => r.state === 'running', 30_000);
    const until = Date.now() + 20_000;
    while (
      (
        await db.su.query(
          `SELECT 1 FROM run_events WHERE run_id = $1 AND type = 'MODEL_REQUESTED'`,
          [running.id],
        )
      ).rowCount === 0
    ) {
      if (Date.now() > until) throw new Error('no model request');
      await new Promise((r) => setTimeout(r, 100));
    }
    const stopped = await fleet('fleet-stop', 'Incident 42: provider compromise');
    expect(stopped).toMatchObject({ generation: 1, stopped: true });
    await expect(fleet('fleet-stop', 'again')).rejects.toThrow(/fleet_unchanged/);

    for (const [i, who] of [
      [0, alice],
      [1, bob],
    ] as const) {
      const r = await start(i, who);
      expect([r.status, r.body.code]).toEqual([409, 'fleet_stopped']);
      expect(r.body.detail).not.toMatch(/Incident 42/);
    }
    const done = await waitForRun(
      alice,
      sides[0]!.tenant,
      running.id,
      (r) => !['queued', 'running'].includes(r.state),
      60_000,
    );
    expect(done.state).toBe('failed');
    const [row] = (
      await db.su.query<{ failure_reason: string }>(
        `SELECT failure_reason FROM agent_runs WHERE id = $1`,
        [running.id],
      )
    ).rows;
    expect(row!.failure_reason).toMatch(/fleet_stopped/);
    expect(
      (
        await db.su.query(
          `SELECT 1 FROM run_events WHERE run_id = $1 AND type = 'TOOL_SUCCEEDED'`,
          [running.id],
        )
      ).rows,
    ).toEqual([]);

    // Reads continue; both tenants see the fleet stop (no reason text) and their own report.
    const adm = CompanyAdmission.parse(
      (await bob.get(`/v1/companies/${sides[1]!.p.company}/admission`, sides[1]!.h).expect(200))
        .body,
    );
    expect(adm.fleet.stopped).toBe(true);
    expect(adm.fleet.since).not.toBeNull();
    const report = StopReport.parse(
      (await alice.get(`/v1/tenants/${sides[0]!.tenant}/stop-report`, sides[0]!.h).expect(200))
        .body,
    );
    expect(report.fleet.stopped).toBe(true);
    const mine = report.companies.find((c) => c.companyId === sides[0]!.p.company)!;
    expect(mine.inFlightRuns).toBe(0);
    expect(JSON.stringify(report)).not.toContain(sides[1]!.p.company);
    await bob.get(`/v1/tenants/${sides[0]!.tenant}/stop-report`, sides[1]!.h).expect(404);

    expect(await fleet('fleet-resume', 'Incident 42 resolved')).toMatchObject({
      generation: 2,
      stopped: false,
    });
    slow = false;
    expect((await start(1, bob)).status).toBe(202);
    const decisions = (
      await db.su.query(
        `SELECT generation, stopped, operator FROM platform_stop_decisions ORDER BY generation`,
      )
    ).rows;
    expect(decisions).toEqual([
      { generation: 1, stopped: true, operator: 'test-operator' },
      { generation: 2, stopped: false, operator: 'test-operator' },
    ]);
    await expect(db.su.query(`DELETE FROM platform_stop_decisions`)).rejects.toThrow();
  }, 120_000);
});
