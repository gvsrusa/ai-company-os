/**
 * 5c stop-propagation drill (ADR-0198 / ADR-0203). Against a fresh test database and the real
 * Rust API, for each size N (default 10, 100, 1000 logical runs):
 *
 * 1. arranges N live runs (half queued, half running) in company A and 10 in company B. Runs are
 *    bulk-inserted with SQL: the fence needs a run row, not a model or a worker process;
 * 2. starts a storm of effect authorizations through the real `run_effect_fence`, as the run-bound
 *    `aicos_worker` role with each run's own context (`app.run_id`), over at most 10 connections;
 * 3. pauses company A through `PUT /v1/companies/{id}/admission` while the storm runs, and keeps
 *    going until every run of A has made at least one attempt that began after the pause was
 *    acknowledged;
 * 4. attempts one effect per run of company B;
 * 4a. restarts the API while A is paused (ADR-0221 recovery), checks that A is still paused, and
 *    attempts one more effect per run of A (all must be refused) and one new start (refused);
 * 5. resumes A explicitly (an owner, through the API) and replays each run's last refused effect
 *    (same sequence number) twice: the first replay is authorized, the second must be refused as a
 *    duplicate.
 *
 * Measures: time from the pause acknowledgement to the last refused attempt of that sweep, the
 * number of effects authorized at or after the pause decision's commit time (must be 0), refusal
 * latency, and how many of company B's effects were still authorized (must be all).
 *
 * Usage: AICOS_API_BIN=target/debug/aicos-api node --import tsx scripts/stop-drill.ts [N ...]
 * Needs the local infrastructure (Postgres, Keycloak). Laptop numbers; not a soak test.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import os from 'node:os';
import pg from 'pg';
import { migrateToLatest } from '../packages/database/dist/index.js';
import { OIDC, TEST_ENVELOPE_KEY, pgUrl } from '../tests/support/env.js';
import { client, tokenFor, createTenant, type ApiClient } from '../tests/support/api.js';
import { seedPortfolio, type Portfolio } from '../tests/support/catalog.js';

const SIZES = process.argv
  .slice(2)
  .map(Number)
  .filter((n) => n > 0);
const sizes = SIZES.length ? SIZES : [10, 100, 1000];
const CONNECTIONS = 10;
const OTHER = 10;

async function startApi(databaseUrl: string): Promise<{ child: ChildProcess; url: string }> {
  const bin = process.env.AICOS_API_BIN;
  if (!bin) throw new Error('set AICOS_API_BIN to a built aicos-api binary');
  const child = spawn(bin, [], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      NODE_ENV: 'test',
      API_PORT: '0',
      MGMT_PORT: '0',
      AICOS_BACKGROUND_JOBS: 'false',
      WORKER_ENVELOPE_KEY: TEST_ENVELOPE_KEY,
      DATABASE_POOL_MAX: '4',
      CORS_ORIGINS: '',
      DATABASE_URL: databaseUrl,
      CURSOR_HMAC_KEY: 'test-only-cursor-key-0123456789abcdef',
      OIDC_ISSUER: OIDC.issuer,
      OIDC_AUDIENCE: OIDC.audience,
      OIDC_JWKS_URL: OIDC.jwksUrl,
      TENANT_CREATE_LIMIT_PER_MIN: '100',
      TEMPORAL_TASK_QUEUE: 'stop-drill-unused',
    },
  });
  let out = '';
  if (!child.stdout) throw new Error('no API stdout');
  for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
    out += String(chunk);
    const port = /listening on 127\.0\.0\.1:(\d+)\n/.exec(out)?.[1];
    if (port && /management on/.test(out)) return { child, url: `http://127.0.0.1:${port}` };
  }
  throw new Error('API exited before listening');
}

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? NaN;
};

async function prepare(alice: ApiClient, h: Record<string, string>, p: Portfolio) {
  const cur = (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body;
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: ['test:scripted'],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 3600,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug: 'drill-agent',
          name: 'Drill agent',
          roleTitle: 'Engineer',
          instructions: 'Drill.',
          allowedTools: ['task_details'],
          modelRoutes: ['test:scripted'],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}

/** N live runs, each on its own task (one live run per task), half queued and half running. */
async function arrange(su: pg.Client, tenant: string, p: Portfolio, agent: string, n: number) {
  const { rows } = await su.query<{ id: string }>(
    `WITH owner AS (SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner' LIMIT 1),
          t AS (INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by, state)
                SELECT $1, $2, $3, 'Drill task ' || g, owner.user_id, 'running'
                  FROM generate_series(1, $5) g, owner RETURNING id)
     INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version,
       instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits,
       effective_tools, initiated_by, state, started_at)
     SELECT $1, $2, $3, t.id, $4, 1, 'sha256:' || repeat('a', 64), 'test', 'scripted', 'test@1',
            'drill-' || gen_random_uuid(), '{}', ARRAY['task_details'], owner.user_id,
            CASE WHEN row_number() OVER () % 2 = 0 THEN 'running' ELSE 'queued' END,
            CASE WHEN row_number() OVER () % 2 = 0 THEN now() END
       FROM t, owner RETURNING id`,
    [tenant, p.company, p.commerceProject, agent, n],
  );
  return rows.map((r) => r.id);
}

type Attempt = {
  run: string;
  seq?: number;
  startedAt: number;
  endedAt: number;
  ok: boolean;
  code?: string;
};

async function attempt(
  wk: pg.Client,
  tenant: string,
  company: string,
  run: string,
  seq: number,
): Promise<Attempt> {
  const startedAt = performance.now();
  try {
    await wk.query('BEGIN');
    await wk.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
      [tenant, run],
    );
    await wk.query(
      `INSERT INTO run_effect_authorizations (tenant_id, company_id, run_id, seq, kind, name)
       VALUES ($1,$2,$3,$4,'tool','task_details')`,
      [tenant, company, run, seq],
    );
    await wk.query('COMMIT');
    return { run, seq, startedAt, endedAt: performance.now(), ok: true };
  } catch (e) {
    await wk.query('ROLLBACK').catch(() => undefined);
    const m = /(run_effect_refused: [a-z_]+|run_cancel_requested|run_deadline_passed)/.exec(
      (e as Error).message,
    );
    const code =
      m?.[1] ?? (/duplicate key/.test((e as Error).message) ? 'duplicate' : (e as Error).message);
    return { run, seq, startedAt, endedAt: performance.now(), ok: false, code };
  }
}

async function drill(
  n: number,
  ctx: {
    su: pg.Client;
    workers: pg.Client[];
    alice: ApiClient;
    tenant: string;
    restart: () => Promise<ApiClient>;
  },
) {
  const { su, workers, tenant } = ctx;
  let alice = ctx.alice;
  const wk0 = workers[0];
  if (!wk0) throw new Error('no worker connections');
  const h = { 'X-Tenant-Id': tenant };
  const a = await seedPortfolio(alice, tenant, `drill${n}a`);
  const b = await seedPortfolio(alice, tenant, `drill${n}b`);
  const [agentA, agentB] = [await prepare(alice, h, a), await prepare(alice, h, b)];
  const t0 = performance.now();
  const runsA = await arrange(su, tenant, a, agentA, n);
  const runsB = await arrange(su, tenant, b, agentB, OTHER);
  const arrangeMs = performance.now() - t0;

  const seq = new Map<string, number>();
  const next = (run: string) => {
    const s = (seq.get(run) ?? 0) + 1;
    seq.set(run, s);
    return s;
  };
  let pauseAck = Infinity;
  const pending = new Set(runsA); // runs still without an attempt begun after the ack
  const attempts: Attempt[] = [];
  let cursor = 0;
  let stop = false;
  const storm = Promise.all(
    workers.map(async (wk) => {
      while (!stop) {
        const run = runsA[cursor++ % runsA.length] ?? runsA[0] ?? '';
        const r = await attempt(wk, tenant, a.company, run, next(run));
        attempts.push(r);
        if (r.startedAt > pauseAck) {
          pending.delete(run);
          if (pending.size === 0) stop = true;
        }
      }
    }),
  );
  // Let the storm run, then pause company A through the API.
  await new Promise((r) => setTimeout(r, 250));
  const gen = (await alice.get(`/v1/companies/${a.company}/admission`, h).expect(200)).body
    .generation as number;
  const pauseSent = performance.now();
  await alice
    .put(
      `/v1/companies/${a.company}/admission`,
      { paused: true, reason: `stop drill N=${n}` },
      { ...h, 'If-Match': `"${gen}"` },
    )
    .expect(200);
  pauseAck = performance.now();
  await storm;

  // Company B: one effect per run after the pause.
  const other = await Promise.all(
    runsB.map((run, i) =>
      attempt(workers[i % workers.length] ?? wk0, tenant, b.company, run, next(run)),
    ),
  );

  // Restart while paused: the pause is durable, so nothing new is authorized afterwards either.
  const restart0 = performance.now();
  alice = await ctx.restart();
  const restartMs = performance.now() - restart0;
  const stillPaused = (await alice.get(`/v1/companies/${a.company}/admission`, h).expect(200)).body
    .paused as boolean;
  const afterRestart = await Promise.all(
    runsA.map((run, i) =>
      attempt(workers[i % workers.length] ?? wk0, tenant, a.company, run, next(run)),
    ),
  );
  const [task] = (
    await su.query<{ id: string }>(
      `INSERT INTO tasks (tenant_id, company_id, project_id, title, created_by, state)
       SELECT $1, $2, $3, 'Drill start while paused', user_id, 'ready' FROM memberships
        WHERE tenant_id = $1 AND role = 'owner' LIMIT 1 RETURNING id`,
      [tenant, a.company, a.commerceProject],
    )
  ).rows;
  if (!task) throw new Error('no owner to create the task');
  const startWhilePaused = (await alice.post(`/v1/tasks/${task.id}/runs`, { agentId: agentA }, h))
    .status;

  const [decision] = (
    await su.query<{ created_at: Date }>(
      `SELECT created_at FROM company_admission_decisions WHERE company_id = $1 AND paused ORDER BY generation DESC LIMIT 1`,
      [a.company],
    )
  ).rows;
  if (!decision) throw new Error('the pause decision is missing');
  const [counts] = (
    await su.query<{ before: number; after: number }>(
      `SELECT count(*) FILTER (WHERE authorized_at < $2)::int AS before,
              count(*) FILTER (WHERE authorized_at >= $2)::int AS after
         FROM run_effect_authorizations WHERE company_id = $1`,
      [a.company, decision.created_at],
    )
  ).rows;
  // Recovery: an owner resumes explicitly; each run replays its last refused effect (same seq)
  // twice. The first replay is authorized once; the second is a duplicate and must be refused.
  await alice
    .put(
      `/v1/companies/${a.company}/admission`,
      { paused: false, reason: `stop drill N=${n} over` },
      { ...h, 'If-Match': `"${gen + 1}"` },
    )
    .expect(200);
  const lastRefusedSeq = new Map<string, number>();
  for (const x of attempts) if (!x.ok && x.seq !== undefined) lastRefusedSeq.set(x.run, x.seq);
  const replay = async (pass: number) => {
    let ok = 0;
    const list = [...lastRefusedSeq.entries()];
    await Promise.all(
      workers.map(async (wk, w) => {
        for (let i = w; i < list.length; i += workers.length) {
          const [run, s] = list[i] ?? ['', 0];
          if ((await attempt(wk, tenant, a.company, run, s)).ok) ok++;
        }
      }),
    );
    return `${ok}/${list.length} (replay ${pass})`;
  };
  const resumedReplay = await replay(1);
  const duplicateReplay = await replay(2);
  const afterAck = attempts.filter((x) => x.startedAt > pauseAck);
  const refusedAfter = afterAck.filter((x) => !x.ok);
  const codes: Record<string, number> = {};
  for (const x of attempts.filter((y) => !y.ok)) {
    const k = x.code ?? 'unknown';
    codes[k] = (codes[k] ?? 0) + 1;
  }
  const lastRefused = Math.max(...refusedAfter.map((x) => x.endedAt));
  return {
    runs: n,
    arrangeMs: Math.round(arrangeMs),
    attemptsTotal: attempts.length,
    authorizedBeforePause: counts?.before,
    authorizedAtOrAfterPauseCommit: counts?.after,
    attemptsBegunAfterAck: afterAck.length,
    admittedAmongThose: afterAck.filter((x) => x.ok).length,
    refusalCodes: codes,
    restartWhilePausedMs: Math.round(restartMs),
    pausedAfterRestart: stillPaused,
    afterRestartAdmitted: `${afterRestart.filter((x) => x.ok).length}/${afterRestart.length}`,
    startWhilePausedStatus: startWhilePaused,
    pauseRequestMs: Math.round(pauseAck - pauseSent),
    ackToLastRefusalMs: Math.round(lastRefused - pauseAck),
    refusalLatencyP50Ms: +pct(
      refusedAfter.map((x) => x.endedAt - x.startedAt),
      50,
    ).toFixed(2),
    refusalLatencyP95Ms: +pct(
      refusedAfter.map((x) => x.endedAt - x.startedAt),
      95,
    ).toFixed(2),
    otherCompanyAdmitted: `${other.filter((x) => x.ok).length}/${other.length}`,
    afterResumeReplayAdmitted: resumedReplay,
    duplicateReplayAdmitted: duplicateReplay,
  };
}

async function main() {
  const name = `aicos_drill_${Date.now().toString(36)}`;
  const admin = new pg.Client({ connectionString: pgUrl('aicos_owner', 'postgres') });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  let api: ChildProcess | undefined;
  const su = new pg.Client({ connectionString: pgUrl('postgres', name) });
  const workers: pg.Client[] = [];
  try {
    await migrateToLatest(pgUrl('aicos_owner', name));
    await su.connect();
    const started = await startApi(pgUrl('app_runtime', name));
    api = started.child;
    await tokenFor('alice@alpha.test');
    const alice = client(started.url, 'alice@alpha.test');
    const tenant = await createTenant(alice, 'stop-drill');
    for (let i = 0; i < CONNECTIONS; i++) {
      const wk = new pg.Client({ connectionString: pgUrl('aicos_worker', name) });
      await wk.connect();
      workers.push(wk);
    }
    let url = started.url;
    const restart = async () => {
      const old = api;
      if (old && old.exitCode === null) {
        const closed = once(old, 'exit');
        old.kill('SIGKILL');
        await closed;
      }
      const s = await startApi(pgUrl('app_runtime', name));
      api = s.child;
      url = s.url;
      return client(url, 'alice@alpha.test');
    };
    const results = [];
    for (const n of sizes) {
      const r = await drill(n, {
        su,
        workers,
        alice: client(url, 'alice@alpha.test'),
        tenant,
        restart,
      });
      console.log(JSON.stringify(r));
      results.push(r);
    }
    console.log(
      JSON.stringify({
        host: `${os.type()} ${os.release()} ${os.arch()}, ${os.cpus().length} CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GiB`,
        node: process.version,
        connections: CONNECTIONS,
        ok: results.every(
          (r) =>
            r.authorizedAtOrAfterPauseCommit === 0 &&
            r.admittedAmongThose === 0 &&
            r.pausedAfterRestart &&
            r.afterRestartAdmitted.startsWith('0/') &&
            r.startWhilePausedStatus === 409 &&
            r.otherCompanyAdmitted === `${OTHER}/${OTHER}` &&
            r.duplicateReplayAdmitted.startsWith('0/'),
        ),
      }),
    );
  } finally {
    for (const wk of workers) await wk.end().catch(() => undefined);
    await su.end().catch(() => undefined);
    if (api && api.exitCode === null) {
      const closed = once(api, 'exit');
      api.kill('SIGTERM');
      await closed;
    }
    const s = new pg.Client({ connectionString: pgUrl('postgres', 'postgres') });
    await s.connect();
    await s.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await s.end();
  }
}

await main();
