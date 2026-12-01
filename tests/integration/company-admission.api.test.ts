import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CompanyAdmission,
  ExecutionPolicy,
  InvitationCreated,
  Objective,
  PlanDraft,
  PlanDraftLaunchResult,
  PlanDraftLaunchView,
  Project,
} from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { ScriptedModel, startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * ADR-0194: pausing admission of new task runs for one company. A direct start, a plan launch and
 * a run authorized in advance are refused while paused, and the authorization stays failed after
 * resume. A sibling company keeps starting work. A pause and a start serialize on the company
 * row in either order, and the decision survives an API restart. Members, auditors, other
 * tenants and stale or missing If-Match change nothing. Real PostgreSQL with RLS, Keycloak,
 * Temporal and the planning activities; only the model is scripted.
 */
let db: TestDatabase;
let api: RustTestApi;
let worker: TestWorker;
let alice: ApiClient; // owner
let dave: ApiClient; // member
let carol: ApiClient; // auditor
let bob: ApiClient; // owner of another tenant
let p: Portfolio;
let tenant: string;
let h: Record<string, string>;
let bh: Record<string, string>;
let objective: ReturnType<typeof Objective.parse>;
const ids: Record<string, string> = {};

const SCRIPTED = 'test:scripted';
const PLAN = JSON.stringify({
  tasks: [
    { key: 'schema', title: 'Design the order schema' },
    { key: 'api', title: 'Build the orders API', dependsOn: ['schema'] },
  ],
});
let mode: 'plan' | 'slow-tool' = 'plan';
const model = new ScriptedModel((_s, messages) =>
  mode === 'plan'
    ? { content: PLAN, promptTokens: 10, completionTokens: 10 }
    : (messages as { role: string }[]).every((m) => m.role !== 'assistant')
      ? {
          toolCalls: [{ id: 'td', name: 'task_details', arguments: {} }],
          promptTokens: 10,
          completionTokens: 10,
          delayMs: 4000,
        }
      : { content: 'done', promptTokens: 10, completionTokens: 10 },
);
const taskQueue = `test-admission-${randomUUID()}`;
const ifm = (v: number | string) => ({ ...h, 'If-Match': `"${v}"` });
const path = (company = p.company) => `/v1/companies/${company}/admission`;
const read = async (who = alice, company = p.company) =>
  CompanyAdmission.parse((await who.get(path(company), h).expect(200)).body);
const decide = (paused: boolean, v: number, who = alice, company = p.company) =>
  who.put(path(company), { paused, reason: paused ? 'Investigating spend' : 'Resolved' }, ifm(v));
const q = async <T extends Record<string, unknown>>(text: string, values: unknown[] = []) =>
  (await db.su.query<T & pg.QueryResultRow>(text, values)).rows;
const modelEvents = async (runId: string, type: string) =>
  (
    await q<{ n: number }>(
      'SELECT count(*)::int AS n FROM run_events WHERE run_id = $1 AND type = $2',
      [runId, type],
    )
  )[0]!.n;
const runsOf = async (taskId: string) =>
  q<{ id: string }>('SELECT id FROM agent_runs WHERE task_id = $1', [taskId]);

async function task(title: string, project = p.commerceProject) {
  const id = (
    await alice
      .post(`/v1/projects/${project}/tasks`, { title, description: 'Do it.' }, h)
      .expect(201)
  ).body.id as string;
  await q(`UPDATE tasks SET state = 'ready' WHERE id = $1`, [id]);
  return id;
}
const start = (taskId: string, agent = ids.builder!) =>
  alice.post(`/v1/tasks/${taskId}/runs`, { agentId: agent }, h);

async function agent(slug: string, company = p.company) {
  return (
    await alice
      .post(
        `/v1/companies/${company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Engineer',
          instructions: 'Work carefully.',
          allowedTools: ['task_details'],
          modelRoutes: [SCRIPTED],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function policy(company: string) {
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [SCRIPTED],
        maxSteps: cur.maxSteps,
        maxToolCalls: cur.maxToolCalls,
        maxTotalTokens: cur.maxTotalTokens,
        maxDurationSeconds: 60,
        maxCostMicros: cur.maxCostMicros,
        routing: cur.routing,
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
}

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, { taskQueue });
  worker = await startTestWorker(db, taskQueue, () => model);
  alice = await api.as('alice@alpha.test');
  dave = await api.as('dave@alpha.test');
  carol = await api.as('carol@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'admission');
  h = { 'X-Tenant-Id': tenant };
  bh = { 'X-Tenant-Id': await createTenant(bob, 'admission-other') };
  for (const [who, role] of [
    [dave, 'member'],
    [carol, 'auditor'],
  ] as const) {
    const inv = InvitationCreated.parse(
      (await alice.post(`/v1/tenants/${tenant}/invitations`, { role }).expect(201)).body,
    );
    await who.post('/v1/invitations/redeem', { code: inv.code }).expect(200);
  }
  p = await seedPortfolio(alice, tenant);
  await policy(p.company);
  ids.planner = await agent('planner');
  ids.builder = await agent('builder');
  ids.sibling = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'sibling', name: 'Sibling' })
      .expect(201)
  ).body.id as string;
  await policy(ids.sibling);
  ids.siblingProject = (
    await alice
      .post(`/v1/companies/${ids.sibling}/projects`, { slug: 'side', name: 'Side' }, h)
      .expect(201)
  ).body.id as string;
  ids.siblingAgent = await agent('sibling-builder', ids.sibling);
  objective = Objective.parse(
    (
      await alice
        .post(`/v1/companies/${p.company}/objectives`, { title: 'Ship order history' }, h)
        .expect(201)
    ).body,
  );
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(
      `/v1/projects/${p.commerceProject}`,
      { objectiveId: objective.id },
      ifm(commerce.version),
    )
    .expect(200);
}, 120_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  await db?.drop();
});

describe('company admission (ADR-0194)', () => {
  it('starts open, states its exact coverage, and only an owner or admin may change it', async () => {
    const a = await read();
    expect(a).toMatchObject({ generation: 0, paused: false, reason: null, history: [] });
    expect(a.covers.join(' ')).toMatch(/plan/);
    expect(a.doesNotCover.join(' ')).toMatch(/already sent/);
    expect(a.covers.join(' ')).toMatch(/Running work at its next/);
    expect(a.changePermitted).toBe(true);
    expect((await read(carol)).changePermitted).toBe(false);
    expect((await read(dave)).changePermitted).toBe(false);
    await decide(true, 0, dave).expect(403);
    await decide(true, 0, carol).expect(403);
    await bob.put(path(), { paused: true, reason: 'x' }, { ...bh, 'If-Match': '"0"' }).expect(404);
    await bob.get(path(), bh).expect(404);
    await alice.put(path(), { paused: true, reason: 'x' }, h).expect(428);
    await decide(true, 3).expect(412);
    await alice.put(path(), { paused: true, reason: '  ' }, ifm(0)).expect(400);
    await alice.put(path(), { paused: 'yes', reason: 'x' }, ifm(0)).expect(400);
    await alice.put(path(), { paused: true, reason: 'x', extra: 1 }, ifm(0)).expect(400);
    await decide(false, 0).expect(409);
    expect(await q('SELECT 1 FROM company_admission_decisions')).toEqual([]);
  });

  it('a pause refuses a direct start, a plan launch and a deferred start; a sibling company keeps working; resume needs fresh authority', async () => {
    // Plan first, while open: its tasks and a deferred authorization exist before the pause.
    const draft = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: p.commerceProject, agentId: ids.planner },
            h,
          )
          .expect(201)
      ).body,
    );
    let d = draft;
    const until = Date.now() + 30_000;
    while (d.status === 'draft' || d.status === 'generating') {
      if (Date.now() > until) throw new Error(`draft still ${d.status}`);
      await new Promise((res) => setTimeout(res, 200));
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${draft.id}`, h).expect(200)).body);
    }
    await alice.post(`/v1/plan-drafts/${draft.id}/apply`, {}, ifm(d.version)).expect(200);
    const view = PlanDraftLaunchView.parse(
      (await alice.get(`/v1/plan-drafts/${draft.id}/launch`, h).expect(200)).body,
    );
    const t = Object.fromEntries(view.tasks.map((x) => [x.key, x]));
    // Deferred: authorize the waiting task while open.
    await alice
      .put(
        `/v1/tasks/${t.api!.taskId}/run-intent`,
        { agentId: ids.builder, expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
        ifm(t.api!.version),
      )
      .expect(200);

    const direct = await task('Direct start');
    const before = await read();
    const paused = CompanyAdmission.parse((await decide(true, before.generation).expect(200)).body);
    expect(paused).toMatchObject({ generation: 1, paused: true, reason: 'Investigating spend' });
    expect(paused.decidedBy).toMatchObject({ you: true });
    expect(paused.inFlight.deferredStarts).toBe(1);
    await decide(true, 1).expect(409);

    const refused = await start(direct);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('company_paused');
    expect(refused.body.detail).toMatch(/Investigating spend/);
    expect(await runsOf(direct)).toEqual([]);

    const launch = PlanDraftLaunchResult.parse(
      (
        await alice
          .post(
            `/v1/plan-drafts/${draft.id}/launch`,
            {
              items: [
                {
                  taskId: t.schema!.taskId,
                  agentId: ids.builder,
                  expectedVersion: t.schema!.version,
                },
              ],
            },
            h,
          )
          .expect(200)
      ).body,
    );
    expect(launch.items[0]).toMatchObject({ outcome: 'refused' });
    expect(launch.items[0]!.reasons[0]!.code).toBe('company_paused');
    expect(await runsOf(t.schema!.taskId)).toEqual([]);

    // The deferred start: its dependency clears while paused. Nothing starts; it fails.
    await alice
      .delete(`/v1/tasks/${t.api!.taskId}/dependencies/${t.schema!.taskId}`, h)
      .expect(204);
    expect(await runsOf(t.api!.taskId)).toEqual([]);
    const [intent] = await q<{ state: string; failure_code: string }>(
      'SELECT state, failure_code FROM task_run_intents WHERE task_id = $1',
      [t.api!.taskId],
    );
    expect(intent).toMatchObject({ state: 'failed', failure_code: 'company_paused' });

    // A sibling company in the same tenant is unaffected.
    const side = await task('Sibling work', ids.siblingProject);
    await start(side, ids.siblingAgent).expect(202);
    expect(await runsOf(side)).toHaveLength(1);

    // Survives a restart of the API.
    await api.restart();
    expect((await start(direct)).status).toBe(409);

    // Resume: new starts work; the failed authorization is not revived.
    const resumed = CompanyAdmission.parse((await decide(false, 1).expect(200)).body);
    expect(resumed).toMatchObject({ generation: 2, paused: false, reason: 'Resolved' });
    expect(resumed.history.map((x) => [x.generation, x.paused])).toEqual([
      [2, false],
      [1, true],
    ]);
    await start(direct).expect(202);
    expect(await runsOf(t.api!.taskId)).toEqual([]);
    const audits = await q<{ action: string; actor_id: string }>(
      `SELECT action, actor_id::text FROM audit_events WHERE resource_id = $1 AND action LIKE 'company.admission_%' ORDER BY created_at`,
      [p.company],
    );
    expect(audits.map((a) => a.action)).toEqual([
      'company.admission_paused',
      'company.admission_resumed',
    ]);
  }, 120_000);

  it('a start holding the company lock finishes first; the pause waits for it', async () => {
    const taskId = await task('Start before pause');
    const v = (await read()).generation;
    const tx = new pg.Client({ connectionString: db.superUrl });
    await tx.connect();
    try {
      await tx.query('BEGIN');
      await tx.query('SELECT 1 FROM companies WHERE id = $1 FOR SHARE', [p.company]);
      let settled = false;
      const pause = decide(true, v).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((res) => setTimeout(res, 750));
      expect(settled).toBe(false);
      await tx.query('COMMIT');
      expect((await pause).status).toBe(200);
    } finally {
      await tx.end();
    }
    expect((await start(taskId)).status).toBe(409);
    await decide(false, v + 1).expect(200);
  });

  it('a pause holding the company lock wins; the start that waited for it is refused', async () => {
    const taskId = await task('Start during pause');
    const v = (await read()).generation;
    const [{ alice: aliceId }] = await q<{ alice: string }>(
      `SELECT user_id::text AS alice FROM memberships WHERE tenant_id = $1 AND role = 'owner'`,
      [tenant],
    );
    const tx = new pg.Client({ connectionString: db.superUrl });
    await tx.connect();
    try {
      await tx.query('BEGIN');
      await tx.query(
        `INSERT INTO company_admission_decisions (tenant_id, company_id, generation, paused, reason, decided_by)
         VALUES ($1, $2, $3, true, 'Held pause', $4)`,
        [tenant, p.company, v + 1, aliceId],
      );
      let settled = false;
      const s = start(taskId).then((r) => {
        settled = true;
        return r;
      });
      await new Promise((res) => setTimeout(res, 750));
      expect(settled).toBe(false);
      await tx.query('COMMIT');
      const r = await s;
      expect(r.status).toBe(409);
      expect(r.body.code).toBe('company_paused');
    } finally {
      await tx.end();
    }
    expect(await runsOf(taskId)).toEqual([]);
    await decide(false, v + 1).expect(200);
  });

  it('a pause stops running work at its next effect and refuses plan drafting; earlier receipts stay', async () => {
    mode = 'slow-tool';
    try {
      const taskId = await task('Running when paused');
      const run = (await start(taskId).expect(202)).body as { id: string };
      // The first model call is authorized, then takes a while; pause while it runs.
      await waitForRun(alice, tenant, run.id, (r) => r.state === 'running', 30_000);
      const until = Date.now() + 20_000;
      while ((await modelEvents(run.id, 'MODEL_REQUESTED')) === 0) {
        if (Date.now() > until) throw new Error('no model reservation');
        await new Promise((r) => setTimeout(r, 100));
      }
      const v = (await read()).generation;
      await decide(true, v).expect(200);
      const done = await waitForRun(
        alice,
        tenant,
        run.id,
        (r) => !['queued', 'running'].includes(r.state),
        60_000,
      );
      expect(done.state).toBe('failed');
      const [r] = await q<{ failure_reason: string }>(
        'SELECT failure_reason FROM agent_runs WHERE id = $1',
        [run.id],
      );
      expect(r!.failure_reason).toMatch(/company_paused/);
      // The model call authorized before the pause kept its receipt; the tool after it never ran.
      expect(await modelEvents(run.id, 'MODEL_COMPLETED')).toBe(1);
      expect(
        await q(`SELECT 1 FROM run_events WHERE run_id = $1 AND type = 'TOOL_SUCCEEDED'`, [run.id]),
      ).toEqual([]);
      // Planning is refused while paused.
      const plan = await alice.post(
        `/v1/objectives/${objective.id}/plan-drafts`,
        { projectId: p.commerceProject, agentId: ids.planner },
        h,
      );
      expect([plan.status, plan.body.code]).toEqual([409, 'company_paused']);
      await decide(false, v + 1).expect(200);
    } finally {
      mode = 'plan';
    }
  }, 120_000);

  it('decisions are append-only and only the next generation is accepted', async () => {
    const v = (await read()).generation;
    const [{ id }] = await q<{ id: string }>(
      'SELECT id FROM company_admission_decisions ORDER BY generation DESC LIMIT 1',
    );
    await expect(
      db.su.query(`UPDATE company_admission_decisions SET reason = 'edited' WHERE id = $1`, [id]),
    ).rejects.toThrow();
    await expect(
      db.su.query('DELETE FROM company_admission_decisions WHERE id = $1', [id]),
    ).rejects.toThrow();
    const [{ alice: aliceId }] = await q<{ alice: string }>(
      `SELECT user_id::text AS alice FROM memberships WHERE tenant_id = $1 AND role = 'owner'`,
      [tenant],
    );
    await expect(
      db.su.query(
        `INSERT INTO company_admission_decisions (tenant_id, company_id, generation, paused, reason, decided_by)
         VALUES ($1, $2, $3, true, 'skip', $4)`,
        [tenant, p.company, v + 2, aliceId],
      ),
    ).rejects.toThrow(/next generation/);
  });
});
