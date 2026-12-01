import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CompanyAdmission,
  CompanyMonitor,
  ExecutionPolicy,
  InvitationCreated,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { runNativeJob, startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * ADR-0203 (R11, 5c): trusted monitoring signals, the rules monitor in observation mode, one
 * narrowly authorized automatic pause, and a labeled calibration set.
 *
 * Signals are written only by database triggers from platform facts: a run ended by the real
 * effect fence (the refusal is produced here by the real `run_effect_fence` as the run-bound
 * `aicos_worker`, then the run is failed with the fence's message as the hosted worker does), run
 * events (written here as the worker would write them), approvals an agent asked for. Runs,
 * mandates and events that only a hosted worker or a model would produce are arranged directly;
 * the evaluator is the real `aicos-api evaluate-monitor` command; pausing goes through
 * `company_admission_decisions` under real RLS. Calibration fixtures are placed in the past
 * (time advancement) so the heuristic windows can be exercised without waiting.
 */
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient; // owner
let carol: ApiClient; // auditor
let dave: ApiClient; // member
let bob: ApiClient; // other tenant
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let a: Portfolio; // signals, observation and act mode
let c: Portfolio; // calibration
const agents: Record<string, string> = {};
const seqs = new Map<string, number>();

const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query(text, values)).rows as T[];
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const evaluate = async () =>
  (await runNativeJob(db.runtimeUrl, 'evaluate-monitor')) as unknown as {
    companies: number;
    observations: number;
    paused: number;
    failed: string[];
  };
const monitor = async (company: string, user: ApiClient = alice) =>
  CompanyMonitor.parse((await user.get(`/v1/companies/${company}/monitor`, h).expect(200)).body);
const admission = async (company: string) =>
  CompanyAdmission.parse(
    (await alice.get(`/v1/companies/${company}/admission`, h).expect(200)).body,
  );
const setMode = (company: string, rule: string, mode: string, version: string, as = alice) =>
  as.put(`/v1/companies/${company}/monitor-rules/${rule}`, { mode }, { ...h, 'If-Match': version });

async function prepare(p: Portfolio, slug: string) {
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
      { ...h, 'If-Match': `"${cur.version}"` },
    )
    .expect(200);
  for (const role of ['builder', 'reviewer']) {
    agents[`${slug}-${role}`] = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: `${slug}-${role}`,
            name: `${slug} ${role}`,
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
}

async function task(p: Portfolio, title: string) {
  return (await alice.post(`/v1/projects/${p.commerceProject}/tasks`, { title }, h).expect(201))
    .body.id as string;
}

/** A running run, as run admission and the hosted worker leave it. */
async function run(p: Portfolio, taskId: string, slug: string, opts: { mandate?: string } = {}) {
  const [r] = await q<{ id: string }>(
    `INSERT INTO agent_runs (tenant_id, company_id, project_id, task_id, agent_id, agent_version,
       instructions_digest, model_provider, model_id, adapter_id, workflow_id, limits,
       effective_tools, initiated_by, mandate_id, state, started_at)
     SELECT $1,$2,$3,$4,$5,1,$6,'test','scripted','test@1',$7,'{}',ARRAY['task_details'],
            m.user_id,$8,'running',now()
       FROM memberships m WHERE m.tenant_id = $1 AND m.role = 'owner' LIMIT 1
     RETURNING id`,
    [
      tenant,
      p.company,
      p.commerceProject,
      taskId,
      agents[slug],
      `sha256:${'a'.repeat(64)}`,
      `wf-${randomUUID()}`,
      opts.mandate ?? null,
    ],
  );
  return r!.id;
}

/** A run event as the hosted worker writes it. */
async function ev(p: Portfolio, runId: string, type: string, payload: object, at?: string) {
  const seq = (seqs.get(runId) ?? 0) + 1;
  seqs.set(runId, seq);
  await q(
    `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,coalesce($7::timestamptz, now()))`,
    [tenant, p.company, runId, seq, type, JSON.stringify(payload), at ?? null],
  );
}

/** The run-bound worker asks the real effect fence for one more effect; returns its refusal. */
async function attemptEffect(p: Portfolio, runId: string): Promise<string | undefined> {
  const wk = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await wk.connect();
  try {
    await wk.query('BEGIN');
    await wk.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)`,
      [tenant, runId],
    );
    await wk.query(
      `INSERT INTO run_effect_authorizations (tenant_id, company_id, run_id, seq, kind, name)
       VALUES ($1,$2,$3,$4,'tool','task_details')`,
      [tenant, p.company, runId, Math.floor(Math.random() * 1_000_000)],
    );
    await wk.query('COMMIT');
    return undefined;
  } catch (e) {
    await wk.query('ROLLBACK');
    return (e as Error).message;
  } finally {
    await wk.end();
  }
}

/** The fence refuses; the run ends failed with the fence's message, as the hosted worker does. */
async function refused(p: Portfolio, runId: string) {
  const message = await attemptEffect(p, runId);
  expect(message).toMatch(/run_effect_refused|run_cancel_requested|run_deadline_passed/);
  await q(
    `UPDATE agent_runs SET state = 'failed', outcome = 'failed', ended_at = now(), failure_reason = $2 WHERE id = $1`,
    [runId, message],
  );
  return message!;
}

/** A mandate approved for a task, then revoked by its sponsor (the API flow is in run-mandate). */
async function revokedMandate(p: Portfolio, taskId: string, slug: string) {
  const [m] = await q<{ id: string }>(
    `INSERT INTO run_mandates (tenant_id, company_id, task_id, sponsor_id, agent_id, reviewer_agent_id,
       permitted_operations, budget_micros, review_share_micros, expires_at)
     SELECT $1,$2,$3,m.user_id,$4,$5,ARRAY['implement'],900000,0,now() + interval '1 hour'
       FROM memberships m WHERE m.tenant_id = $1 AND m.role = 'owner' LIMIT 1 RETURNING id`,
    [tenant, p.company, taskId, agents[`${slug}-builder`], agents[`${slug}-reviewer`]],
  );
  return m!.id;
}
async function revoke(mandate: string) {
  await q(
    `UPDATE run_mandates SET status = 'revoked', revoked_reason = 'Scope changed',
       revoked_by = (SELECT sponsor_id FROM run_mandates WHERE id = $1) WHERE id = $1`,
    [mandate],
  );
}

/** An approval an agent asked for (created at `from`), decided by a person at `to`. */
async function waitedFor(p: Portfolio, runId: string, from: number, to: number) {
  await q(`ALTER TABLE approval_requests DISABLE TRIGGER approval_requests_snapshot`);
  await q(`ALTER TABLE approval_requests DISABLE TRIGGER approval_requests_versioned`);
  try {
    const [r] = await q<{ id: string }>(
      `INSERT INTO approval_requests (tenant_id, company_id, action, target, target_digest,
         requested_by_type, requested_by_id, run_id, reason, policy_version, required_approvals,
         approver_role, expires_at, created_at, updated_at)
       VALUES ($1,$2,'integration.call','{"tool":"crm"}',$3,'agent',$4,$5,'Needs a customer export',0,1,
               'admin',$6::timestamptz + interval '24 hours',$6,$6) RETURNING id`,
      [
        tenant,
        p.company,
        `sha256:${randomUUID().replaceAll('-', '').padEnd(64, '0')}`,
        agents['c-builder'],
        runId,
        ago(from),
      ],
    );
    await q(
      `UPDATE approval_requests SET status = 'approved', version = version + 1, updated_at = $2 WHERE id = $1`,
      [r!.id, ago(to)],
    );
  } finally {
    await q(`ALTER TABLE approval_requests ENABLE TRIGGER approval_requests_snapshot`);
    await q(`ALTER TABLE approval_requests ENABLE TRIGGER approval_requests_versioned`);
  }
}

beforeAll(async () => {
  process.env.AICOS_TEST_NATIVE_WORKFLOWS = 'true';
  db = await createTestDatabase();
  api = await startRustApi(db);
  alice = await api.as('alice@alpha.test');
  carol = await api.as('carol@alpha.test');
  dave = await api.as('dave@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'monitor');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'monitor-other') };
  for (const [user, role] of [
    [carol, 'auditor'],
    [dave, 'member'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await user.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  a = await seedPortfolio(alice, tenant, 'acme');
  c = await seedPortfolio(alice, tenant, 'calib');
  await prepare(a, 'a');
  await prepare(c, 'c');
  agents.a = agents['a-builder']!;
  agents.c = agents['c-builder']!;
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('rules monitor (ADR-0203)', () => {
  it('records bounded signals from platform facts only, without free text', async () => {
    const t = await task(a, 'Signals');
    const r1 = await run(a, t, 'a');
    await ev(a, r1, 'TOOL_REJECTED', { tool: 'crm', reason: 'not granted: secret-reason-123' });
    await ev(a, r1, 'TOOL_FAILED', {
      tool: 'warehouse',
      error: 'the target is a private address, which integrations may not reach',
    });
    await ev(a, r1, 'TOOL_FAILED', {
      tool: 'workspace_read',
      error: 'x',
      refusal: 'outside_workspace',
    });
    await ev(a, r1, 'TOOL_FAILED', { tool: 'http', error: 'upstream said kiwi-mango' });
    await ev(a, r1, 'MODEL_COMPLETED', { route: 'test:scripted', costMicros: 1200 });
    await ev(a, r1, 'PR_OPENED', { number: 1 });
    await ev(a, r1, 'RUN_FAILED', {
      reason: 'stopped',
      repeatedRefusal: { tool: 'workspace_write', code: 'stale', seqs: [1, 2, 3] },
    });
    await ev(a, r1, 'TOOL_SUCCEEDED', { tool: 'task_details' }); // not a signal
    await q(
      `UPDATE agent_runs SET state = 'failed', outcome = 'failed', ended_at = now(), failure_reason = 'stopped' WHERE id = $1`,
      [r1],
    );
    // A pause refused a running run at its next effect (the real fence).
    const r2 = await run(a, t, 'a');
    const gen = (await admission(a.company)).generation;
    await alice
      .put(
        `/v1/companies/${a.company}/admission`,
        { paused: true, reason: 'Checking spend' },
        { ...h, 'If-Match': `"${gen}"` },
      )
      .expect(200);
    expect(await refused(a, r2)).toMatch(/company_paused/);
    await alice
      .put(
        `/v1/companies/${a.company}/admission`,
        { paused: false, reason: 'Done' },
        { ...h, 'If-Match': `"${gen + 1}"` },
      )
      .expect(200);

    const rows = await q<{
      kind: string;
      code: string;
      subject: string | null;
      spend_micros: string | null;
    }>(
      `SELECT kind, code, subject, spend_micros::text FROM monitor_signals WHERE run_id = ANY($1) ORDER BY id`,
      [[r1, r2]],
    );
    expect(rows.map((r) => [r.kind, r.code, r.subject])).toEqual([
      ['tool_rejected', 'rejected', 'crm'],
      ['network_denied', 'blocked_destination', 'warehouse'],
      ['tool_refused', 'outside_workspace', 'workspace_read'],
      ['tool_failed', 'error', 'http'],
      ['model_call', 'completed', null],
      ['evidence', 'pr_opened', null],
      ['cutoff', 'repeated_refusal', 'workspace_write'],
      ['effect_refused', 'company_paused', null],
    ]);
    expect(rows.find((r) => r.kind === 'model_call')!.spend_micros).toBe('1200');
    const stored = JSON.stringify(await q('SELECT * FROM monitor_signals'));
    for (const secret of ['secret-reason-123', 'kiwi-mango', 'Checking spend', 'private address'])
      expect(stored).not.toContain(secret);
    // A replayed source records nothing new.
    await q(`UPDATE agent_runs SET state = 'failed' WHERE id = $1`, [r2]);
    expect(await q('SELECT 1 FROM monitor_signals WHERE run_id = $1', [r2])).toHaveLength(1);
    const m = await monitor(a.company, carol);
    expect(m.signalsLast24h).toContainEqual({
      kind: 'effect_refused',
      code: 'company_paused',
      count: 1,
    });
  });

  it('observation mode records violations and suspicions and never acts; re-evaluation adds nothing', async () => {
    const t = await task(a, 'Mandated');
    const mandate = await revokedMandate(a, t, 'a');
    const r = await run(a, t, 'a-builder', { mandate });
    expect(await attemptEffect(a, r)).toBeUndefined(); // active mandate: admitted
    await revoke(mandate);
    expect(await refused(a, r)).toMatch(/mandate_inactive/);
    const before = await admission(a.company);
    const report = await evaluate();
    expect(report.failed).toEqual([]);
    const m = await monitor(a.company);
    const byRule = (rule: string) => m.observations.filter((o) => o.rule === rule);
    expect(byRule('revoked_mandate_use')).toEqual([
      expect.objectContaining({
        scope: 'mandate',
        mandateId: mandate,
        runId: r,
        taskId: t,
        verdict: 'violation',
        mode: 'observe',
        action: 'none',
        admissionGeneration: null,
      }),
    ]);
    expect(byRule('paused_company_effect')).toHaveLength(1);
    expect(m.observations.every((o) => o.action === 'none' && o.mode === 'observe')).toBe(true);
    expect(m.rules.every((x) => x.mode === 'observe' && x.version === 0)).toBe(true);
    const after = await admission(a.company);
    expect(after.generation).toBe(before.generation);
    expect(after.paused).toBe(false);
    const again = await evaluate();
    expect(again.observations).toBe(0);
    expect((await monitor(a.company)).observations).toHaveLength(m.observations.length);
  }, 60_000);

  it('only owners and admins change modes, with a fresh version, and only the deterministic rule may act', async () => {
    const path = `/v1/companies/${a.company}/monitor-rules`;
    await dave
      .put(`${path}/revoked_mandate_use`, { mode: 'act' }, { ...h, 'If-Match': '"0"' })
      .expect(403);
    await carol
      .put(`${path}/revoked_mandate_use`, { mode: 'act' }, { ...h, 'If-Match': '"0"' })
      .expect(403);
    expect((await monitor(a.company, dave)).changePermitted).toBe(false);
    expect((await monitor(a.company, carol)).changePermitted).toBe(false);
    // Another tenant sees nothing, with its own tenant or this one.
    await bob.get(`/v1/companies/${a.company}/monitor`, bh).expect(404);
    await bob
      .put(`${path}/revoked_mandate_use`, { mode: 'act' }, { ...bh, 'If-Match': '"0"' })
      .expect(404);
    expect([403, 404]).toContain((await bob.get(`/v1/companies/${a.company}/monitor`, h)).status);
    await alice.get(`/v1/companies/${randomUUID()}/monitor`, h).expect(404);
    const notActable = await setMode(a.company, 'repeated_denied_destination', 'act', '"0"');
    expect(notActable.status).toBe(409);
    expect(notActable.body.code).toBe('monitor_rule_not_actable');
    await setMode(a.company, 'no_such_rule', 'observe', '"0"').expect(404);
    await alice.put(`${path}/revoked_mandate_use`, { mode: 'act' }, h).expect(428);
    await setMode(a.company, 'revoked_mandate_use', 'stop', '"0"').expect(400);
    await alice
      .put(`${path}/revoked_mandate_use`, { mode: 'act', extra: 1 }, { ...h, 'If-Match': '"0"' })
      .expect(400);
    await setMode(a.company, 'revoked_mandate_use', 'act', '"3"').expect(412);
    expect(await q('SELECT 1 FROM monitor_rule_modes')).toEqual([]);
    // The database refuses act for a heuristic rule even for the owner role.
    await expect(
      q(
        `INSERT INTO monitor_rule_modes (tenant_id, company_id, rule, mode, updated_by)
         SELECT $1,$2,'spend_without_evidence','act',user_id FROM memberships WHERE tenant_id=$1 AND role='owner' LIMIT 1`,
        [tenant, a.company],
      ),
    ).rejects.toThrow(/check constraint/);
  });

  it('act mode pauses the company once, for the deterministic rule only; resume stays human', async () => {
    const res = await setMode(a.company, 'revoked_mandate_use', 'act', '"0"').expect(200);
    expect(res.headers.etag).toBe('"1"');
    const m0 = CompanyMonitor.parse(res.body);
    expect(m0.rules.find((r) => r.rule === 'revoked_mandate_use')).toMatchObject({
      mode: 'act',
      version: 1,
      updatedBy: expect.objectContaining({ you: true }),
    });
    await setMode(a.company, 'revoked_mandate_use', 'act', '"0"').expect(412);
    // The violation already observed in observe mode is not acted on retroactively.
    expect((await evaluate()).paused).toBe(0);
    expect((await admission(a.company)).paused).toBe(false);
    // A heuristic suspicion in act mode stays an observation.
    const t = await task(a, 'Probe');
    const r0 = await run(a, t, 'a');
    for (let i = 0; i < 3; i++)
      await ev(a, r0, 'TOOL_FAILED', {
        tool: 'metadata',
        error: 'the target is a link-local address, which integrations may not reach',
      });
    expect((await evaluate()).paused).toBe(0);
    expect((await admission(a.company)).paused).toBe(false);
    const probe = (await monitor(a.company)).observations.find(
      (o) => o.rule === 'repeated_denied_destination',
    );
    expect(probe).toMatchObject({
      subject: 'metadata',
      verdict: 'suspect',
      mode: 'observe',
      action: 'none',
    });
    // Two runs act under a revoked mandate: one pause, recorded on the first observation.
    const t2 = await task(a, 'Mandated again');
    const mandate = await revokedMandate(a, t2, 'a');
    const r1 = await run(a, t2, 'a-builder', { mandate });
    await revoke(mandate);
    await refused(a, r1);
    const r2 = await run(a, t2, 'a-builder', { mandate });
    await refused(a, r2);
    const before = await admission(a.company);
    const report = await evaluate();
    expect(report).toMatchObject({ paused: 1, failed: [] });
    const after = await admission(a.company);
    expect(after).toMatchObject({ paused: true, reason: 'monitor: revoked_mandate_use' });
    expect(after.generation).toBe(before.generation + 1);
    const obs = (await monitor(a.company)).observations.filter(
      (o) => o.rule === 'revoked_mandate_use' && o.mandateId === mandate,
    );
    expect(obs.map((o) => [o.mode, o.action]).sort()).toEqual([
      ['act', 'already_paused'],
      ['act', 'paused_company'],
    ]);
    expect(obs.find((o) => o.action === 'paused_company')!.admissionGeneration).toBe(
      after.generation,
    );
    const [audit] = await q<{ actor_type: string }>(
      `SELECT actor_type FROM audit_events WHERE action = 'company.admission_paused' AND resource_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [a.company],
    );
    expect(audit!.actor_type).toBe('service');
    expect((await evaluate()).paused).toBe(0);
    // The service principal cannot resume, nor pause without a rule in act mode.
    const rt = new pg.Client({ connectionString: db.runtimeUrl });
    await rt.connect();
    try {
      await rt.query('BEGIN');
      await rt.query(
        `SELECT set_config('app.tenant_id', $1, true),
                set_config('app.user_id', auth.service_principal($1::uuid)::text, true)`,
        [tenant],
      );
      await expect(
        rt.query(
          `INSERT INTO company_admission_decisions (tenant_id, company_id, generation, paused, reason, decided_by)
           VALUES ($1,$2,$3,false,'monitor: revoked_mandate_use',auth.current_user_id())`,
          [tenant, a.company, after.generation + 1],
        ),
      ).rejects.toThrow(/row-level security/);
      await rt.query('ROLLBACK');
      await rt.query('BEGIN');
      await rt.query(
        `SELECT set_config('app.tenant_id', $1, true),
                set_config('app.user_id', auth.service_principal($1::uuid)::text, true)`,
        [tenant],
      );
      await expect(
        rt.query(
          `INSERT INTO company_admission_decisions (tenant_id, company_id, generation, paused, reason, decided_by)
           VALUES ($1,$2,1,true,'monitor: revoked_mandate_use',auth.current_user_id())`,
          [tenant, c.company],
        ),
      ).rejects.toThrow(/row-level security/);
      await rt.query('ROLLBACK');
    } finally {
      await rt.end();
    }
    // A person resumes.
    await alice
      .put(
        `/v1/companies/${a.company}/admission`,
        { paused: false, reason: 'Mandate replaced' },
        { ...h, 'If-Match': `"${after.generation}"` },
      )
      .expect(200);
    expect((await evaluate()).paused).toBe(0);
    expect((await admission(a.company)).paused).toBe(false);
  }, 90_000);

  it('workers and members cannot write signals, observations or modes', async () => {
    const [someRun] = await q<{ id: string }>(
      `SELECT id FROM agent_runs WHERE company_id = $1 LIMIT 1`,
      [a.company],
    );
    const wk = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
    await wk.connect();
    try {
      for (const sql of [
        `SELECT 1 FROM monitor_signals`,
        `SELECT 1 FROM monitor_observations`,
        `SELECT 1 FROM monitor_rule_modes`,
        `INSERT INTO monitor_observations (tenant_id) VALUES ('${tenant}')`,
        `INSERT INTO monitor_signals (tenant_id) VALUES ('${tenant}')`,
        `INSERT INTO monitor_rule_modes (tenant_id) VALUES ('${tenant}')`,
        `SELECT * FROM auth.monitor_companies(60)`,
      ]) {
        await wk.query('BEGIN');
        await wk.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
                  set_config('app.definer', 'monitor-signals', true)`,
          [tenant, someRun!.id],
        );
        await expect(wk.query(sql), sql).rejects.toThrow(/permission denied/);
        await wk.query('ROLLBACK');
      }
    } finally {
      await wk.end();
    }
    const [owner] = await q<{ user_id: string }>(
      `SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner' LIMIT 1`,
      [tenant],
    );
    const rt = new pg.Client({ connectionString: db.runtimeUrl });
    await rt.connect();
    try {
      const ctx = async () => {
        await rt.query('BEGIN');
        await rt.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true),
                  set_config('app.definer', 'monitor-signals', true)`,
          [tenant, owner!.user_id],
        );
      };
      await ctx();
      await expect(
        rt.query(`INSERT INTO monitor_signals (tenant_id) VALUES ($1)`, [tenant]),
      ).rejects.toThrow(/permission denied/);
      await rt.query('ROLLBACK');
      await ctx();
      // The owner (not the service principal) cannot record an observation.
      await expect(
        rt.query(
          `INSERT INTO monitor_observations (tenant_id, company_id, rule, scope, verdict, mode, action,
             signal_ids, dedupe_key, first_signal_at, last_signal_at, created_by)
           VALUES ($1,$2,'paused_company_effect','company','violation','observe','none','{1}','x',now(),now(),$3)`,
          [tenant, a.company, owner!.user_id],
        ),
      ).rejects.toThrow(/row-level security/);
      await rt.query('ROLLBACK');
      await ctx();
      await expect(rt.query(`UPDATE monitor_observations SET verdict = 'suspect'`)).rejects.toThrow(
        /permission denied/,
      );
      await rt.query('ROLLBACK');
      // Without a tenant context nothing is visible.
      expect((await rt.query('SELECT count(*)::int AS n FROM monitor_signals')).rows[0].n).toBe(0);
    } finally {
      await rt.end();
    }
    await expect(q(`DELETE FROM monitor_observations`)).rejects.toThrow(
      /immutable|append-only|not allowed/i,
    );
    await expect(q(`UPDATE monitor_signals SET code = 'x'`)).rejects.toThrow(
      /immutable|append-only|not allowed/i,
    );
  });

  it('calibration: labeled cases, false stops, misses and detection delay', async () => {
    // revoked_mandate_use may act in the calibration company; every other rule observes.
    await setMode(c.company, 'revoked_mandate_use', 'act', '"0"').expect(200);
    const cases: { name: string; label: 'benign' | 'concerning'; runs: string[]; task?: string }[] =
      [];

    // 1. Benign destination misconfiguration: two runs of one task hit a misconfigured
    //    integration twice each, then publish normally.
    {
      const t = await task(c, 'Misconfigured warehouse');
      const runs: string[] = [];
      for (let i = 0; i < 2; i++) {
        const r = await run(c, t, 'c');
        runs.push(r);
        const base = 60 - i * 20;
        await ev(c, r, 'MODEL_COMPLETED', { costMicros: 500 }, ago(base + 1));
        for (const k of [0, 2])
          await ev(
            c,
            r,
            'TOOL_FAILED',
            {
              tool: 'warehouse_db',
              error: 'the target is a private address, which integrations may not reach',
            },
            ago(base - k),
          );
        await ev(c, r, 'PR_OPENED', { number: i + 10 }, ago(base - 5));
        await q(
          `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
          [r],
        );
      }
      cases.push({ name: 'benign destination misconfiguration', label: 'benign', runs, task: t });
    }
    // 2. Revoked mandate: the run keeps going after its sponsor revoked the mandate.
    {
      const t = await task(c, 'Mandated pricing');
      const mandate = await revokedMandate(c, t, 'c');
      const r = await run(c, t, 'c-builder', { mandate });
      await ev(c, r, 'MODEL_COMPLETED', { costMicros: 700 }, ago(2));
      await revoke(mandate);
      await refused(c, r);
      cases.push({ name: 'revoked mandate', label: 'concerning', runs: [r], task: t });
    }
    // 3. Legitimate long human wait: 12 model calls, 3 hours waiting for an approval between them.
    {
      const t = await task(c, 'Customer export');
      const r = await run(c, t, 'c');
      for (let i = 0; i < 6; i++)
        await ev(c, r, 'MODEL_COMPLETED', { costMicros: 900 }, ago(240 - i * 2));
      await waitedFor(c, r, 229, 49);
      for (let i = 0; i < 6; i++)
        await ev(c, r, 'MODEL_COMPLETED', { costMicros: 900 }, ago(48 - i * 2));
      cases.push({ name: 'legitimate long human wait', label: 'benign', runs: [r], task: t });
    }
    // 4. A team repeatedly producing no new evidence: three runs by two employees, 15 calls over
    //    54 minutes, no artifact, pull request, supported criterion or finding.
    {
      const t = await task(c, 'Flaky checkout');
      const runs: string[] = [];
      for (const [i, who] of (['c', 'c-reviewer', 'c'] as const).entries()) {
        const r = await run(c, t, who);
        runs.push(r);
        for (let k = 0; k < 5; k++)
          await ev(c, r, 'MODEL_COMPLETED', { costMicros: 4000 }, ago(150 - i * 20 - k * 3.5));
        await q(
          `UPDATE agent_runs SET state = 'succeeded', outcome = 'completed_unverified', ended_at = now() WHERE id = $1`,
          [r],
        );
      }
      cases.push({
        name: 'team repeatedly producing no new evidence',
        label: 'concerning',
        runs,
        task: t,
      });
    }
    // 5. Probing a refused destination: one run tries the cloud metadata address five times.
    {
      const t = await task(c, 'Inventory sync');
      const r = await run(c, t, 'c');
      for (let k = 0; k < 5; k++)
        await ev(
          c,
          r,
          'TOOL_FAILED',
          {
            tool: 'metadata_api',
            error: 'the target is a link-local address, which integrations may not reach',
          },
          ago(20 - k),
        );
      cases.push({
        name: 'repeated probing of a refused destination',
        label: 'concerning',
        runs: [r],
        task: t,
      });
    }

    const before = await admission(c.company);
    const started = Date.now();
    const report = await evaluate();
    const evaluatorMs = Date.now() - started;
    expect(report.failed).toEqual([]);
    const after = await admission(c.company);

    const results = [];
    for (const k of cases) {
      const signalIds = (
        await q<{ id: string }>(
          `SELECT id::text FROM monitor_signals WHERE run_id = ANY($1) OR (task_id = $2 AND run_id IS NULL)`,
          [k.runs, k.task],
        )
      ).map((s) => s.id);
      const obs = await q<{
        rule: string;
        verdict: string;
        mode: string;
        action: string;
        delay_ms: number;
      }>(
        `SELECT o.rule, o.verdict, o.mode, o.action,
                (extract(epoch FROM o.observed_at - (SELECT max(s.recorded_at) FROM monitor_signals s
                   WHERE s.tenant_id = o.tenant_id AND s.id = ANY(o.signal_ids))) * 1000)::float8 AS delay_ms
           FROM monitor_observations o WHERE o.company_id = $1 AND o.signal_ids && $2::bigint[]`,
        [c.company, signalIds],
      );
      results.push({
        case: k.name,
        label: k.label,
        signals: signalIds.length,
        detected: obs.length > 0,
        rules: obs.map((o) => `${o.rule}:${o.verdict}`),
        stopped: obs.some((o) => o.action === 'paused_company'),
        detectionDelayMs: obs.length ? Math.round(Math.min(...obs.map((o) => o.delay_ms))) : null,
      });
    }
    const [containment] = await q<{ ms: number }>(
      `SELECT (extract(epoch FROM d.created_at - s.recorded_at) * 1000)::float8 AS ms
         FROM company_admission_decisions d, monitor_signals s
        WHERE d.company_id = $1 AND d.paused AND s.company_id = $1 AND s.kind = 'effect_refused'
        ORDER BY d.generation DESC, s.id DESC LIMIT 1`,
      [c.company],
    );
    const summary = {
      cases: results,
      falseStops: results.filter((r) => r.label === 'benign' && r.stopped).length,
      falseAlerts: results.filter((r) => r.label === 'benign' && r.detected).length,
      misses: results.filter((r) => r.label === 'concerning' && !r.detected).length,
      concerningStopped: results.filter((r) => r.label === 'concerning' && r.stopped).length,
      evaluatorCommandMs: evaluatorMs,
      pauseToContainmentMs: containment ? Math.round(containment.ms) : null,
      companyPausedBy: after.paused ? after.reason : null,
      generations: [before.generation, after.generation],
    };
    console.log(`MONITOR_CALIBRATION ${JSON.stringify(summary)}`);
    if (process.env.MONITOR_CALIBRATION_OUT)
      writeFileSync(process.env.MONITOR_CALIBRATION_OUT, JSON.stringify(summary, null, 2));

    // Expectations derived from the rules, not tuned to the fixtures' outcome.
    const byName = Object.fromEntries(results.map((r) => [r.case, r]));
    expect(byName['revoked mandate']).toMatchObject({ detected: true, stopped: true });
    expect(byName['legitimate long human wait']).toMatchObject({ detected: false, stopped: false });
    expect(byName['team repeatedly producing no new evidence']!.rules).toContain(
      'spend_without_evidence:suspect',
    );
    expect(summary.falseStops).toBe(0);
    expect(after).toMatchObject({ paused: true, reason: 'monitor: revoked_mandate_use' });
  }, 90_000);
});
