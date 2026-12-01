import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { startNativeWorkflows } from '../support/native-workflows.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ExecutionPolicy, Objective, PlanDraft, Project } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { createTenant, TEST_ENVELOPE_KEY, type ApiClient } from '../support/api.js';
import { fetchHistory } from '../support/history.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { pgUrl } from '../support/env.js';

/**
 * ADR-0067: a planning run uses the founder's stored (vault:) model credential. Real Keycloak
 * users, real PostgreSQL with RLS, real Temporal and the real planning activities on the
 * run-bound aicos_worker role. The scripted model stands in for the model server and records
 * the credential the platform worker resolved for it.
 *
 * The run-bound policy lets a generating draft read only the secret named by an endpoint one of
 * its recorded routes names (exact route match), of its own company, and nothing once finished.
 * A revoked credential fails the draft with a reason the founder can act on; no value appears
 * in a draft, a problem, the workflow history or a log line.
 */
const marker = randomBytes(9).toString('hex');
const PLAIN = {
  planner: `planner-PLAINTEXT-${marker}-a`,
  unrelated: `unrelated-PLAINTEXT-${marker}-b`,
  otherCompany: `other-company-PLAINTEXT-${marker}-c`,
  gone: `gone-PLAINTEXT-${marker}-d`,
};
const ALL_PLAIN = Object.values(PLAIN);
const K1 = randomBytes(32).toString('base64');
const VAULTED = 'openai-compatible:vaulted:m';
const REVOKED = 'openai-compatible:revoked:m';
const GOOD_PLAN = JSON.stringify({
  tasks: [{ key: 'one', title: 'Do the first thing', description: 'Small.' }],
});

let db: TestDatabase;
let api: RustTestApi;
let providerPort = 0;
let stopNative: (() => Promise<void>) | undefined;
let alice: ApiClient;
let p: Portfolio;
let company2: string;
let h: Record<string, string>;
let objective: string;
let planner: string;
let revokedPlanner: string;
const logs: string[] = [];
const modelCalls: { route: string; credential: string | null | undefined }[] = [];
const provider = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const alias = req.url?.split('/')[1];
  modelCalls.push({
    route: `openai-compatible:${alias}:${body.model}`,
    credential: req.headers.authorization?.replace(/^Bearer /, ''),
  });
  await new Promise((r) => setTimeout(r, 500));
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      choices: [{ message: { role: 'assistant', content: GOOD_PLAN }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 10 },
    }),
  );
});
const taskQueue = `test-planning-vault-${randomUUID()}`;
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

async function waitDraft(id: string) {
  const until = Date.now() + 30_000;
  for (;;) {
    const d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${id}`, h).expect(200)).body);
    if (d.status !== 'draft' && d.status !== 'generating') return d;
    if (Date.now() > until) throw new Error(`draft ${id} still ${d.status}`);
    await new Promise((res) => setTimeout(res, 200));
  }
}
async function draft(agentId: string) {
  const r = await alice
    .post(`/v1/objectives/${objective}/plan-drafts`, { projectId: p.commerceProject, agentId }, h)
    .expect(201);
  return waitDraft(PlanDraft.parse(r.body).id);
}
const runIdOf = async (draftId: string) =>
  (
    await db.su.query<{ planning_run_id: string }>(
      `SELECT planning_run_id FROM plan_drafts WHERE id = $1`,
      [draftId],
    )
  ).rows[0]!.planning_run_id;

/** A copy of `like` still generating, with its own planning run id and the given routes. */
async function generating(like: string, routes: string[]) {
  const r = await db.su.query<{ planning_run_id: string }>(
    `INSERT INTO plan_drafts (tenant_id, company_id, objective_id, objective_version, objective_title,
       objective_description, project_id, project_name, agent_id, agent_version, planner_name,
       planner_instructions, model_routes, limits, status, planning_run_id, created_by, updated_by,
       dispatch_deadline)
     SELECT tenant_id, company_id, objective_id, objective_version, objective_title,
       objective_description, project_id, project_name, agent_id, agent_version, planner_name,
       planner_instructions, $2::text[], limits, 'generating', gen_random_uuid(), created_by,
       updated_by, now() + interval '1 hour'
       FROM plan_drafts WHERE id = $1
     RETURNING planning_run_id`,
    [like, routes],
  );
  return r.rows[0]!.planning_run_id;
}

/** The secret names the run-bound worker can read (and mark used) as planning run `runId`. */
async function visibleAs(runId: string, tenant = h['X-Tenant-Id']!) {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      // The current worker's capability declaration (withRunTx, ADR-0081).
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
                set_config('app.spend_ledger', '1', true)`,
      [tenant, runId],
    );
    const read = await c.query<{ company_id: string; name: string }>(
      `SELECT company_id, name FROM tenant_secrets ORDER BY name`,
    );
    const touched = await c.query<{ name: string }>(
      `UPDATE tenant_secrets SET last_used_at = now() RETURNING name`,
    );
    await c.query('ROLLBACK');
    return {
      read: read.rows.map((r) => `${r.company_id === p.company ? '' : 'other:'}${r.name}`),
      touched: touched.rows.map((r) => r.name).sort(),
    };
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  db = await createTestDatabase();
  const planningTaskQueue = taskQueue + '-rust';
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw Error('compatible model fixture unavailable');
  providerPort = address.port;
  stopNative = await startNativeWorkflows(taskQueue, undefined, undefined, {
    workerDatabaseUrl: pgUrl('aicos_worker', db.name),
    onOutput: (line) => logs.push(line),
    envelopeKey: TEST_ENVELOPE_KEY,
    planningTaskQueue,
    transportEnv: { SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', TEST_VAULT_K1: K1 },
    modelTransport: { ollamaUrl: 'http://127.0.0.1:1', allowLoopbackEndpoints: true },
  });
  api = await startRustApi(db, {
    taskQueue,
    onOutput: (line) => {
      logs.push(line);
    },
    env: {
      TEMPORAL_PLANNING_TASK_QUEUE: planningTaskQueue,
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
    },
  });
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'planning-vault-tenant');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  company2 = (
    await alice
      .post(`/v1/tenants/${tenant}/companies`, { slug: 'second', name: 'Second' }, h)
      .expect(201)
  ).body.id as string;

  const secret = (company: string, name: string, value: string) =>
    alice.put(`/v1/companies/${company}/secrets/${name}`, { value }, h).expect(201);
  await secret(p.company, 'PLANNER_KEY', PLAIN.planner);
  await secret(p.company, 'UNRELATED_KEY', PLAIN.unrelated);
  await secret(p.company, 'GONE_KEY', PLAIN.gone);
  // Another company of the same tenant, with a secret of the same name as the planner's.
  await secret(company2, 'PLANNER_KEY', PLAIN.otherCompany);

  const endpoint = (company: string, alias: string, credentialRef: string) =>
    alice
      .post(
        `/v1/companies/${company}/model-endpoints`,
        {
          alias,
          baseUrl: `http://127.0.0.1:${providerPort}/${alias}/v1`,
          credentialRef,
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: 0,
        },
        h,
      )
      .expect(201);
  await endpoint(p.company, 'vaulted', 'vault:PLANNER_KEY');
  await endpoint(p.company, 'unrelated', 'vault:UNRELATED_KEY');
  await endpoint(p.company, 'revoked', 'vault:GONE_KEY');
  // An alias that extends "vaulted": an exact match must not confuse the two.
  await endpoint(p.company, 'vaulted-two', 'vault:UNRELATED_KEY');
  await endpoint(company2, 'vaulted', 'vault:PLANNER_KEY');

  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: cur.allowedTools,
        allowedModelRoutes: [VAULTED, REVOKED],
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
  const agent = async (slug: string, route: string) =>
    (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug,
            name: slug,
            roleTitle: 'Planner',
            instructions: 'Plan carefully.',
            allowedTools: ['task_details'],
            modelRoutes: [route],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
  planner = await agent('vault-planner', VAULTED);
  revokedPlanner = await agent('revoked-planner', REVOKED);

  objective = Objective.parse(
    (
      await alice
        .post(
          `/v1/companies/${p.company}/objectives`,
          { title: 'Ship order history', description: 'Customers see their past orders.' },
          h,
        )
        .expect(201)
    ).body,
  ).id;
  const commerce = Project.parse(
    (await alice.get(`/v1/projects/${p.commerceProject}`, h).expect(200)).body,
  );
  await alice
    .patch(`/v1/projects/${p.commerceProject}`, { objectiveId: objective }, ifm(commerce.version))
    .expect(200);
}, 180_000);

afterAll(async () => {
  await stopNative?.();
  provider.closeAllConnections();
  provider.close();
  await api?.close();
  await db?.drop();
});

let readyDraft: string;
let revokedDraft: string;

describe('planning with a stored model credential', () => {
  it('a vault-credentialed endpoint works for planning', async () => {
    const d = await draft(planner);
    expect(d.status).toBe('ready');
    expect(d.failureReason).toBeNull();
    expect(d.tasks.map((t) => t.key)).toEqual(['one']);
    readyDraft = d.id;
    const calls = modelCalls.filter((c) => c.route === VAULTED);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    // The company's own key, never the same-named secret of another company.
    expect(calls.every((c) => c.credential === PLAIN.planner)).toBe(true);
    // The use is recorded in its own short transaction under the planning-run policy, which
    // matches only while the draft is generating (best effort, ADR-0047/0067).
    await expect
      .poll(async () => {
        const r = await db.su.query<{ last_used_at: Date | null }>(
          `SELECT last_used_at FROM tenant_secrets WHERE company_id = $1 AND name = 'PLANNER_KEY'`,
          [p.company],
        );
        return r.rows[0]?.last_used_at !== null;
      })
      .toBe(true);
  });

  it('a revoked credential fails the draft with an actionable reason and no model call', async () => {
    await alice.delete(`/v1/companies/${p.company}/secrets/GONE_KEY`, ifm(1)).expect(200);
    const before = modelCalls.length;
    const d = await draft(revokedPlanner);
    expect(d.status).toBe('failed');
    expect(d.failureReason).toBe(
      'The model endpoint "revoked" uses the credential vault:GONE_KEY, which was revoked. ' +
        'Set a new value for the company secret GONE_KEY, or point the endpoint at another ' +
        'credential, then generate the plan again.',
    );
    expect(modelCalls.slice(before).some((c) => c.route === REVOKED)).toBe(false);
    revokedDraft = d.id;
  });
});

describe('the planning run reads only the credential its route names', () => {
  it('a generating draft reads (and marks used) only its endpoint secret', async () => {
    const run = await generating(readyDraft, [VAULTED]);
    expect(await visibleAs(run)).toEqual({ read: ['PLANNER_KEY'], touched: ['PLANNER_KEY'] });
  });

  it("an unrelated endpoint's secret is not readable", async () => {
    // The company has UNRELATED_KEY on endpoints no route of this draft names.
    const run = await generating(readyDraft, [VAULTED]);
    expect((await visibleAs(run)).read).not.toContain('UNRELATED_KEY');
    // A route naming the unrelated endpoint is what grants it, and nothing else.
    const other = await generating(readyDraft, ['openai-compatible:unrelated:m']);
    expect(await visibleAs(other)).toEqual({
      read: ['UNRELATED_KEY'],
      touched: ['UNRELATED_KEY'],
    });
  });

  it('routes match the endpoint alias exactly, never as a pattern', async () => {
    // "vaulted-two" holds UNRELATED_KEY; a route naming "vaulted" must not reach it, nor one
    // naming a longer or shorter alias reach "vaulted".
    for (const route of [
      'openai-compatible:vaulted-tw:m',
      'openai-compatible:vaulte:m',
      'openai-compatible:vaulted_:m',
      'openai-compatible:%:m',
      'openai-compatible:_aulted:m',
      'test:vaulted:m',
    ])
      expect((await visibleAs(await generating(readyDraft, [route]))).read).toEqual([]);
    expect(
      (await visibleAs(await generating(readyDraft, ['openai-compatible:vaulted-two:m']))).read,
    ).toEqual(['UNRELATED_KEY']);
    // Aliases cannot carry pattern characters at all.
    await alice
      .post(
        `/v1/companies/${p.company}/model-endpoints`,
        {
          alias: 'vault_ed',
          baseUrl: 'http://127.0.0.1:9/v1',
          pricePer1kPromptMicros: 0,
          pricePer1kCompletionMicros: 0,
        },
        h,
      )
      .expect(400);
  });

  it("another company's secret is not readable", async () => {
    // company2 has an endpoint "vaulted" with its own PLANNER_KEY; a draft of p.company that
    // names "vaulted" sees only its own company's secret.
    const run = await generating(readyDraft, [VAULTED]);
    expect((await visibleAs(run)).read).toEqual(['PLANNER_KEY']);
    // Another tenant's context sees nothing for this run.
    expect(await visibleAs(run, randomUUID())).toEqual({ read: [], touched: [] });
  });

  it('a completed draft can no longer read', async () => {
    expect(await visibleAs(await runIdOf(readyDraft))).toEqual({ read: [], touched: [] });
    expect(await visibleAs(await runIdOf(revokedDraft))).toEqual({ read: [], touched: [] });
  });
});

describe('no credential value leaks', () => {
  it('is absent from drafts, workflow history and logs', async () => {
    const drafts = await db.su.query(`SELECT * FROM plan_drafts`);
    const histories: string[] = [];
    for (const id of [readyDraft, revokedDraft]) {
      const run = await runIdOf(id);
      const history = await fetchHistory(`plan-draft-${run}`);
      expect(history.events?.[0]?.workflowExecutionStartedEventAttributes?.taskQueue?.name).toBe(
        taskQueue + '-rust',
      );
      // Payload bytes decoded as text, so a value carried in any payload would show.
      histories.push(
        JSON.stringify(history, (_k, v: unknown) =>
          v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : v,
        ),
      );
    }
    const haystacks = [JSON.stringify(drafts.rows), ...histories, logs.join('\n')];
    for (const hay of haystacks) for (const v of ALL_PLAIN) expect(hay).not.toContain(v);
    expect(histories.every((x) => x.length > 0)).toBe(true);
  });
});
