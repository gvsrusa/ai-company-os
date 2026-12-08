import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentRun, ExecutionPolicy, ModelEndpoint } from '@aicos/contracts';
import { asRuntime, createTestDatabase, type TestDatabase } from '../support/db.js';
import { pgUrl } from '../support/env.js';
import { startRustApi, type RustTestApi } from '../support/native-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';

/**
 * Cowork 08b follow-up (migration 0232, ADR-0225 item 7): the run-bound worker role reads only
 * the key group of an endpoint its current run names, never writes groups or members, reads
 * batch attempts only through the columns selection needs, and records run attempts only for its
 * own run, its own reservations and a group it can read. Runs here stay queued (no worker polls
 * the queue): the worker role is exercised directly with each run's scope.
 */
const K1 = randomBytes(32).toString('base64');
let db: TestDatabase;
let api: RustTestApi;
let alice: ApiClient;
let bob: ApiClient;
let p: Portfolio;
let tenant: string;
let bobTenant: string;
let h: Record<string, string>;
const endpoints: Record<string, ModelEndpoint> = {};
const groups: Record<string, string> = {};
const runs: Record<string, string> = {};
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });

/** One statement as aicos_worker in a run's scope (with the ledger capability). */
async function asWorker<T = Record<string, unknown>>(
  runId: string,
  sql: string,
  args: unknown[] = [],
  tenantId = tenant,
): Promise<T[]> {
  const c = new pg.Client({ connectionString: pgUrl('aicos_worker', db.name) });
  await c.connect();
  try {
    await c.query('BEGIN');
    await c.query(
      `SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true),
              set_config('app.spend_ledger', '1', true)`,
      [tenantId, runId],
    );
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rows as T[];
  } finally {
    await c.end();
  }
}

const attemptSql = (o: { run: string; group: string; endpoint: string; spend?: string | null }) =>
  [
    `INSERT INTO model_key_run_attempts (tenant_id, company_id, run_id, group_id, group_revision,
       endpoint_id, endpoint_version, route, call_key, sequence, position, credential_ref,
       spend_key, state, reservation, disposition, finished_at)
     VALUES ($1, $2, $3, $4, 1, $5, 1, 'openai-compatible:alpha:m', $6, 1, 1, 'vault:KEY_A', $7,
       $8, $9, CASE WHEN $8 = 'finished' THEN 'refused' END,
       CASE WHEN $8 = 'finished' THEN now() END)`,
    [
      tenant,
      p.company,
      o.run,
      o.group,
      o.endpoint,
      `k${randomUUID().slice(0, 8)}`,
      o.spend ?? null,
      o.spend ? 'claimed' : 'finished',
      o.spend ? 'held' : 'none',
    ],
  ] as const;

beforeAll(async () => {
  db = await createTestDatabase();
  api = await startRustApi(db, {
    // No worker polls this queue: runs stay queued.
    taskQueue: `key-run-rotation-sec-${randomUUID()}`,
    env: {
      SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1',
      TEST_VAULT_K1: K1,
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    },
  });
  alice = await api.as('alice@alpha.test');
  bob = await api.as('bob@beta.test');
  tenant = await createTenant(alice, 'key-run-rotation-sec');
  bobTenant = await createTenant(bob, 'key-run-rotation-sec-b');
  p = await seedPortfolio(alice, tenant);
  await seedPortfolio(bob, bobTenant);
  h = { 'X-Tenant-Id': tenant };
  await alice.put(`/v1/companies/${p.company}/secrets/KEY_A`, { value: 'a-secret' }, h).expect(201);
  for (const [alias, name] of [
    ['a', 'alpha'],
    ['b', 'bravo'],
  ] as const) {
    endpoints[alias] = ModelEndpoint.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/model-endpoints`,
            {
              alias: name,
              baseUrl: `http://127.0.0.1:9/${name}/v1`,
              pricePer1kPromptMicros: 0,
              pricePer1kCompletionMicros: 0,
            },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(201)
      ).body,
    );
    await alice
      .put(
        `/v1/companies/${p.company}/model-key-groups/${endpoints[alias]!.id}`,
        { expectedRevision: 0, members: [{ credentialRef: 'vault:KEY_A', enabled: true }] },
        h,
      )
      .expect(200);
    groups[alias] = (
      await db.su.query<{ id: string }>(`SELECT id FROM model_key_groups WHERE endpoint_id = $1`, [
        endpoints[alias]!.id,
      ])
    ).rows[0]!.id;
  }
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ['openai-compatible:alpha:m', 'openai-compatible:bravo:m'],
        maxSteps: 5,
        maxToolCalls: 5,
        maxTotalTokens: 20_000,
        maxDurationSeconds: 120,
        maxCostMicros: 1_000_000,
        routing: 'ordered',
        sandboxNetwork: cur.sandboxNetwork,
      },
      ifm(cur.version),
    )
    .expect(200);
  // Two queued runs, each naming endpoint a only.
  for (const name of ['one', 'two']) {
    const t = await alice
      .post(`/v1/projects/${p.commerceProject}/tasks`, { title: `T ${name}`, description: 'x' }, h)
      .expect(201);
    await alice
      .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
      .expect(200);
    const agent = (
      await alice
        .post(
          `/v1/companies/${p.company}/agents`,
          {
            slug: `sec-${name}`,
            name,
            roleTitle: 'Analyst',
            instructions: 'x',
            allowedTools: ['task_details'],
            modelRoutes: ['openai-compatible:alpha:m'],
          },
          h,
        )
        .expect(201)
    ).body.id as string;
    runs[name] = AgentRun.parse(
      (await alice.post(`/v1/tasks/${t.body.id}/runs`, { agentId: agent }, h).expect(202)).body,
    ).id;
  }
}, 180_000);

afterAll(async () => {
  await api?.close();
  await db?.drop();
});

describe('worker least privilege on key groups (0232)', () => {
  it("reads only the group, members and backoff of its run's endpoints", async () => {
    const g = await asWorker<{ id: string }>(runs.one!, `SELECT id::text FROM model_key_groups`);
    expect(g.map((x) => x.id)).toEqual([groups.a]);
    const m = await asWorker<{ group_id: string }>(
      runs.one!,
      `SELECT group_id::text, credential_ref, enabled FROM model_key_group_members`,
    );
    expect(m.map((x) => x.group_id)).toEqual([groups.a]);
    expect(
      await asWorker(runs.one!, `SELECT * FROM auth.model_key_backoffs($1::uuid)`, [groups.b]),
    ).toEqual([]);
    // Another tenant's scope with the same run id sees nothing.
    expect(await asWorker(runs.one!, `SELECT id FROM model_key_groups`, [], bobTenant)).toEqual([]);
  });

  it('never writes groups or members and never reads batch attempts beyond selection', async () => {
    for (const sql of [
      `INSERT INTO model_key_groups (tenant_id, company_id, endpoint_id, created_by, updated_by)
         VALUES ('${tenant}', '${p.company}', '${endpoints.b!.id}', gen_random_uuid(), gen_random_uuid())`,
      `UPDATE model_key_groups SET revision = revision + 1`,
      `INSERT INTO model_key_group_members (tenant_id, company_id, group_id, group_revision, position, credential_ref, enabled)
         VALUES ('${tenant}', '${p.company}', '${groups.a}', 1, 2, 'vault:KEY_B', true)`,
      `UPDATE model_key_group_members SET enabled = false`,
      `SELECT * FROM model_key_attempts`,
      `SELECT reason FROM model_key_attempts`,
      `INSERT INTO model_key_attempts (tenant_id) VALUES ('${tenant}')`,
      `DELETE FROM model_key_run_attempts`,
    ])
      await expect(asWorker(runs.one!, sql), sql).rejects.toThrow(/permission denied/);
    expect(
      await asWorker(
        runs.one!,
        `SELECT credential_ref, disposition, retry_after_until FROM model_key_attempts`,
      ),
    ).toEqual([]);
  });

  it('records attempts only for its own run, a readable group and its own reservation', async () => {
    // Another endpoint's group (not named by the run): refused by RLS.
    let [sql, args] = attemptSql({ run: runs.one!, group: groups.b!, endpoint: endpoints.b!.id });
    await expect(asWorker(runs.one!, sql, [...args])).rejects.toThrow(/row-level security/);
    // Another run's id.
    [sql, args] = attemptSql({ run: runs.two!, group: groups.a!, endpoint: endpoints.a!.id });
    await expect(asWorker(runs.one!, sql, [...args])).rejects.toThrow(/row-level security/);
    // Another run's reservation.
    const [reserved] = await asWorker<{ r: { outcome: string } }>(
      runs.two!,
      `SELECT auth.model_spend_reserve('9:1:1:r1', '9', 1, 'openai-compatible:alpha:m', NULL, 0, 0,
         NULL, NULL, NULL, false) AS r`,
    );
    expect(reserved!.r.outcome).toBe('reserved');
    [sql, args] = attemptSql({
      run: runs.one!,
      group: groups.a!,
      endpoint: endpoints.a!.id,
      spend: `${runs.two}:9:1:1:r1`,
    });
    await expect(asWorker(runs.one!, sql, [...args])).rejects.toThrow(/row-level security/);
    // Its own run, its own group, nothing reserved (a refused reference): allowed.
    [sql, args] = attemptSql({ run: runs.one!, group: groups.a!, endpoint: endpoints.a!.id });
    await asWorker(runs.one!, sql, [...args]);
    // The other run cannot finish or rewrite it.
    expect(
      await asWorker(
        runs.two!,
        `UPDATE model_key_run_attempts SET code = 'x_x' WHERE run_id = $1 RETURNING id`,
        [runs.one],
      ),
    ).toEqual([]);
  });

  it('members of the tenant read run attempts; another tenant does not', async () => {
    const userOf = async (tenantId: string) =>
      (
        await db.su.query<{ user_id: string }>(
          `SELECT user_id FROM memberships WHERE tenant_id = $1 AND role = 'owner'`,
          [tenantId],
        )
      ).rows[0]!.user_id;
    const read = (tenantId: string, userId: string) =>
      asRuntime(db.runtimeUrl, { tenantId, userId }, async (c) =>
        Number(
          (await c.query(`SELECT count(*) AS n FROM model_key_run_attempts`)).rows[0].n as string,
        ),
      );
    expect(await read(tenant, await userOf(tenant))).toBeGreaterThan(0);
    expect(await read(bobTenant, await userOf(bobTenant))).toBe(0);
    expect(await read(tenant, await userOf(bobTenant))).toBe(0);
  });
});
