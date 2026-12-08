import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  AgentRun,
  ExecutionPolicy,
  ModelEndpoint,
  ModelKeyGroupList,
  Objective,
  PlanDraft,
  Project,
} from '@aicos/contracts';
import { masterKeyringFromEnv } from '@aicos/integrations';
import { modelRegistry } from '../../apps/worker/src/models.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startRuntimeApi, type RuntimeApi } from '../support/runtime-api.js';
import { createTenant, type ApiClient } from '../support/api.js';
import { seedPortfolio, type Portfolio } from '../support/catalog.js';
import { startTestWorker, waitForRun, type TestWorker } from '../support/runtime.js';

/**
 * Cowork 08b follow-up — run and planning model calls rotate through an endpoint's key group
 * (ADR-0225 addendum item 7, migration 0232). Real PostgreSQL (RLS, the run-bound aicos_worker
 * role and the spend ledger), real Keycloak tokens, real Temporal, a real vault keyring and the
 * production OpenAI-compatible adapter against a local stand-in that records every request with
 * the key it carried. With AICOS_TEST_NATIVE_WORKFLOWS=true the Rust worker makes the calls.
 * Nothing here contacts or qualifies a real provider.
 *
 * Stand-in keys: GOOD answers; BAD is refused (401); LIMITED is rate-limited (429, Retry-After
 * 30); FLAKY fails with 503 (may have been processed). Every endpoint is paid (1000 µ$ per 1k
 * completion tokens), so every reservation holds a real amount.
 */
const K1 = randomBytes(32).toString('base64');
const VAULT = { SECRET_STORE_MASTER_KEY_REF: 'env:TEST_VAULT_K1', TEST_VAULT_K1: K1 };
const ring = masterKeyringFromEnv(VAULT);
const KEY = {
  GOOD: `kg-${randomBytes(12).toString('hex')}`,
  BAD: `kb-${randomBytes(12).toString('hex')}`,
  LIMITED: `kl-${randomBytes(12).toString('hex')}`,
  FLAKY: `kf-${randomBytes(12).toString('hex')}`,
  GONE: `kx-${randomBytes(12).toString('hex')}`,
};
const NAME: Record<string, keyof typeof KEY> = Object.fromEntries(
  Object.entries(KEY).map(([n, v]) => [v, n as keyof typeof KEY]),
);

let db: TestDatabase;
let api: RuntimeApi;
let worker: TestWorker;
let alice: ApiClient;
let p: Portfolio;
let h: Record<string, string>;
let standIn: Server;
/** Every chat request the stand-in received: endpoint alias and the key's name. */
const hits: { alias: string; key: string }[] = [];
const endpoints: Record<string, ModelEndpoint> = {};
const taskQueue = `key-run-rotation-${randomUUID()}`;
const registry = modelRegistry('http://127.0.0.1:9');
const route = (alias: string) => `openai-compatible:${alias}:m`;
const ALIASES = ['rot', 'limited', 'stop', 'gone', 'legacy', 'plan'];
const ifm = (v: number) => ({ ...h, 'If-Match': `"${v}"` });
const sent = (alias: string) => hits.filter((x) => x.alias === alias).map((x) => x.key);

async function project(slug: string) {
  return Project.parse(
    (await alice.post(`/v1/companies/${p.company}/projects`, { slug, name: slug }, h).expect(201))
      .body,
  ).id;
}
async function agent(slug: string, alias: string) {
  return (
    await alice
      .post(
        `/v1/companies/${p.company}/agents`,
        {
          slug,
          name: slug,
          roleTitle: 'Analyst',
          instructions: 'Answer in one short sentence.',
          allowedTools: ['task_details'],
          modelRoutes: [route(alias)],
        },
        h,
      )
      .expect(201)
  ).body.id as string;
}
async function run(alias: string) {
  const pr = await project(`p-${alias}-${randomUUID().slice(0, 6)}`);
  const t = await alice
    .post(`/v1/projects/${pr}/tasks`, { title: `Task ${alias}`, description: 'Answer.' }, h)
    .expect(201);
  await alice
    .post(`/v1/tasks/${t.body.id}/transitions`, { to: 'ready', reason: 'go' }, ifm(1))
    .expect(200);
  const a = await agent(`a-${alias}-${randomUUID().slice(0, 6)}`, alias);
  const started = AgentRun.parse(
    (await alice.post(`/v1/tasks/${t.body.id}/runs`, { agentId: a }, h).expect(202)).body,
  );
  return AgentRun.parse(
    await waitForRun(
      alice,
      h['X-Tenant-Id']!,
      started.id,
      (r) => r.state !== 'queued' && r.state !== 'running',
      90_000,
    ),
  );
}

const attempts = async (runId: string) =>
  (
    await db.su.query<{
      call_key: string;
      sequence: number;
      position: number;
      credential_ref: string;
      credential_revision: number | null;
      spend_key: string | null;
      state: string;
      disposition: string | null;
      code: string | null;
      reservation: string;
      http_status: number | null;
      backoff_s: number | null;
      ledger_state: string | null;
      reserved: string | null;
      settled: string | null;
    }>(
      `SELECT a.call_key, a.sequence, a.position, a.credential_ref, a.credential_revision,
              a.spend_key, a.state, a.disposition, a.code, a.reservation, a.http_status,
              round(extract(epoch FROM a.retry_after_until - a.finished_at))::int AS backoff_s,
              x.state AS ledger_state, x.reserved_micros::text AS reserved,
              x.settled_micros::text AS settled
         FROM model_key_run_attempts a
         LEFT JOIN model_spend_reservations x
           ON x.tenant_id = a.tenant_id AND x.attempt_key = a.spend_key
        WHERE a.run_id = $1 ORDER BY a.claimed_at, a.call_key, a.sequence`,
      [runId],
    )
  ).rows;
const ledger = async (runId: string) =>
  (
    await db.su.query<{ attempt_key: string; state: string; reserved: string }>(
      `SELECT attempt_key, state, reserved_micros::text AS reserved
         FROM model_spend_reservations WHERE run_id = $1 ORDER BY created_at, attempt_key`,
      [runId],
    )
  ).rows;

async function group(alias: string, members: [string, boolean][]) {
  await alice
    .put(
      `/v1/companies/${p.company}/model-key-groups/${endpoints[alias]!.id}`,
      {
        expectedRevision: 0,
        members: members.map(([r, enabled]) => ({ credentialRef: r, enabled })),
      },
      h,
    )
    .expect(200);
}

beforeAll(async () => {
  standIn = createServer((req, res) => {
    const alias = req.url?.split('/')[1] ?? '';
    const key = NAME[(req.headers.authorization ?? '').replace(/^Bearer /, '')] ?? 'NONE';
    req.resume();
    req.on('end', () => {
      hits.push({ alias, key });
      const json = (code: number, b: unknown, headers: Record<string, string> = {}) => {
        res.writeHead(code, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(b));
      };
      if (key === 'BAD') return json(401, { error: { message: 'invalid key' } });
      if (key === 'LIMITED')
        return json(429, { error: { message: 'slow down' } }, { 'retry-after': '30' });
      if (key === 'FLAKY') return json(503, { error: { message: 'overloaded' } });
      if (key !== 'GOOD') return json(401, { error: { message: 'no key' } });
      return json(200, {
        id: `chatcmpl-${randomUUID()}`,
        choices: [{ message: { content: 'Done.' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 30, completion_tokens: 10 },
      });
    });
  }).listen(0, '127.0.0.1');
  await new Promise((r) => standIn.once('listening', r));
  const base = `http://127.0.0.1:${(standIn.address() as AddressInfo).port}`;

  db = await createTestDatabase();
  api = await startRuntimeApi(db, { taskQueue, env: VAULT });
  worker = await startTestWorker(db, taskQueue, registry, {
    secretKeyring: ring,
    workerEnv: VAULT,
    modelTimeoutMs: 5_000,
  });
  alice = await api.as('alice@alpha.test');
  const tenant = await createTenant(alice, 'key-run-rotation');
  p = await seedPortfolio(alice, tenant);
  h = { 'X-Tenant-Id': tenant };
  for (const [name, value] of Object.entries(KEY))
    await alice.put(`/v1/companies/${p.company}/secrets/KEY_${name}`, { value }, h).expect(201);
  for (const alias of ALIASES)
    endpoints[alias] = ModelEndpoint.parse(
      (
        await alice
          .post(
            `/v1/companies/${p.company}/model-endpoints`,
            {
              alias,
              baseUrl: `${base}/${alias}/v1`,
              pricePer1kPromptMicros: 0,
              pricePer1kCompletionMicros: 1000,
              ...(alias === 'legacy' ? { credentialRef: 'vault:KEY_GOOD' } : {}),
            },
            { ...h, 'Idempotency-Key': randomUUID() },
          )
          .expect(201)
      ).body,
    );
  const cur = ExecutionPolicy.parse(
    (await alice.get(`/v1/companies/${p.company}/execution-policy`, h).expect(200)).body,
  );
  await alice
    .put(
      `/v1/companies/${p.company}/execution-policy`,
      {
        allowedTools: ['task_details'],
        allowedModelRoutes: ALIASES.map(route),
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
  await group('rot', [
    ['vault:KEY_BAD', true],
    ['vault:KEY_GOOD', true],
  ]);
  await group('limited', [
    ['vault:KEY_LIMITED', true],
    ['vault:KEY_GOOD', true],
  ]);
  await group('stop', [
    ['vault:KEY_FLAKY', true],
    ['vault:KEY_GOOD', true],
  ]);
  await group('gone', [
    ['vault:KEY_GONE', true],
    ['vault:KEY_BAD', false],
    ['vault:KEY_GOOD', true],
  ]);
  await group('plan', [
    ['vault:KEY_BAD', true],
    ['vault:KEY_GOOD', true],
  ]);
}, 180_000);

afterAll(async () => {
  await worker?.stop();
  await api?.close();
  standIn?.close();
  await db?.drop();
});

describe('run model calls rotate an endpoint key group (ADR-0225 item 7)', () => {
  it('a refused key releases only its reservation; the next key answers once, billed once', async () => {
    const r = await run('rot');
    expect(r.outcome).toBe('completed_unverified');
    expect(sent('rot')).toEqual(['BAD', 'GOOD']);
    const a = await attempts(r.id);
    expect(
      a.map((x) => [x.sequence, x.credential_ref, x.disposition, x.reservation, x.http_status]),
    ).toEqual([
      [1, 'vault:KEY_BAD', 'invalidCredential', 'released', 401],
      [2, 'vault:KEY_GOOD', 'ok', 'settled', null],
    ]);
    // Each attempt was claimed with its own reservation of the same bound, before sending.
    expect(a.map((x) => x.spend_key)).toEqual([
      `${r.id}:${a[0]!.call_key}:r1`,
      `${r.id}:${a[0]!.call_key}:r2`,
    ]);
    expect(a[0]!.reserved).toBe(a[1]!.reserved);
    expect(a.map((x) => [x.ledger_state, x.settled])).toEqual([
      ['released', null],
      ['settled', '10'],
    ]);
    expect(a.every((x) => x.credential_revision === 1)).toBe(true);
    // Nothing else is on the run's ledger: one billable call.
    expect((await ledger(r.id)).map((x) => x.state)).toEqual(['released', 'settled']);
    expect(r.usage.costMicros).toBe(10);
  });

  it('a 429 backs the key off for later runs, which skip it without sending', async () => {
    const first = await run('limited');
    expect(first.outcome).toBe('completed_unverified');
    expect(sent('limited')).toEqual(['LIMITED', 'GOOD']);
    const a = await attempts(first.id);
    expect(a.map((x) => [x.disposition, x.reservation, x.http_status, x.backoff_s])).toEqual([
      ['rateLimited', 'released', 429, 30],
      ['ok', 'settled', null, null],
    ]);
    // The API's selection reads the run's backoff too.
    const list = ModelKeyGroupList.parse(
      (await alice.get(`/v1/companies/${p.company}/model-key-groups`, h).expect(200)).body,
    );
    const item = list.items.find((i) => i.endpoint.alias === 'limited')!;
    expect(item.members.map((m) => [m.credentialRef, m.selection])).toEqual([
      ['vault:KEY_LIMITED', { eligible: false, excludedBy: 'rate_limit_backoff' }],
      ['vault:KEY_GOOD', { eligible: true, excludedBy: null }],
    ]);
    const second = await run('limited');
    expect(second.outcome).toBe('completed_unverified');
    expect(sent('limited')).toEqual(['LIMITED', 'GOOD', 'GOOD']);
    expect((await attempts(second.id)).map((x) => [x.position, x.disposition])).toEqual([
      [2, 'ok'],
    ]);
  });

  it('a 503 keeps the reservation and stops the rotation: the next key is never tried', async () => {
    const r = await run('stop');
    expect(r.outcome).toBe('failed');
    // Every attempt (the step is retried by Temporal) went to FLAKY only.
    expect(sent('stop').length).toBeGreaterThanOrEqual(1);
    expect(new Set(sent('stop'))).toEqual(new Set(['FLAKY']));
    const a = await attempts(r.id);
    expect(a.length).toBe(sent('stop').length);
    for (const x of a) {
      expect([x.sequence, x.disposition, x.reservation, x.http_status]).toEqual([
        1,
        'ambiguous',
        'kept',
        503,
      ]);
      // The hold is kept in full, awaiting reconciliation (ambiguous once the run closed).
      expect(x.ledger_state).toBe('ambiguous');
      expect(Number(x.reserved)).toBeGreaterThan(0);
    }
    // No reservation of the run was released and none belongs to the second key.
    expect((await ledger(r.id)).every((x) => x.state === 'ambiguous')).toBe(true);
    expect((await ledger(r.id)).some((x) => x.attempt_key.endsWith(':r2'))).toBe(false);
  });

  it('a revoked or disabled reference is never sent and reserves nothing', async () => {
    const v = (
      await alice.get(`/v1/companies/${p.company}/secrets`, h).expect(200)
    ).body.items.find((s: { name: string }) => s.name === 'KEY_GONE').version as number;
    await alice.delete(`/v1/companies/${p.company}/secrets/KEY_GONE`, ifm(v)).expect(200);
    const r = await run('gone');
    expect(r.outcome).toBe('completed_unverified');
    expect(sent('gone')).toEqual(['GOOD']);
    expect(
      (await attempts(r.id)).map((x) => [x.position, x.disposition, x.reservation, x.spend_key]),
    ).toEqual([
      [1, 'refused', 'none', null],
      [3, 'ok', 'settled', expect.stringMatching(/:r2$/)],
    ]);
    expect((await ledger(r.id)).map((x) => x.state)).toEqual(['settled']);
  });

  it('an endpoint without a group keeps its single credential path', async () => {
    const r = await run('legacy');
    expect(r.outcome).toBe('completed_unverified');
    expect(sent('legacy')).toEqual(['GOOD']);
    expect(await attempts(r.id)).toEqual([]);
    expect((await ledger(r.id)).map((x) => [x.attempt_key.endsWith(':r1'), x.state])).toEqual([
      [false, 'settled'],
    ]);
  });

  it('a planning call rotates the same way', async () => {
    const pr = await project('plan-rotation');
    const objective = Objective.parse(
      (await alice.post(`/v1/companies/${p.company}/objectives`, { title: 'Plan' }, h).expect(201))
        .body,
    );
    const proj = Project.parse((await alice.get(`/v1/projects/${pr}`, h).expect(200)).body);
    await alice
      .patch(`/v1/projects/${pr}`, { objectiveId: objective.id }, ifm(proj.version))
      .expect(200);
    const planner = await agent('planner-rotation', 'plan');
    const created = PlanDraft.parse(
      (
        await alice
          .post(
            `/v1/objectives/${objective.id}/plan-drafts`,
            { projectId: pr, agentId: planner },
            h,
          )
          .expect(201)
      ).body,
    );
    let d = created;
    const end = Date.now() + 60_000;
    while (d.status === 'draft' || d.status === 'generating') {
      if (Date.now() > end) throw new Error('plan draft did not finish');
      await new Promise((res) => setTimeout(res, 250));
      d = PlanDraft.parse((await alice.get(`/v1/plan-drafts/${created.id}`, h).expect(200)).body);
    }
    // "Done." is not a plan; the call itself rotated once and was billed once.
    expect(sent('plan')).toEqual(['BAD', 'GOOD']);
    const planningRun = (
      await db.su.query<{ planning_run_id: string }>(
        `SELECT planning_run_id FROM plan_drafts WHERE id = $1`,
        [created.id],
      )
    ).rows[0]!.planning_run_id;
    expect(
      (await attempts(planningRun)).map((x) => [x.call_key, x.disposition, x.ledger_state]),
    ).toEqual([
      ['plan:1:1', 'invalidCredential', 'released'],
      ['plan:1:1', 'ok', 'settled'],
    ]);
  });
});

describe('no double billing on replay', () => {
  it('an attempt is claimed once per reservation and finished once', async () => {
    const r = (
      await db.su.query<{ run_id: string; id: string; spend_key: string }>(
        `SELECT run_id, id, spend_key FROM model_key_run_attempts
          WHERE disposition = 'ok' AND call_key NOT LIKE 'plan:%' LIMIT 1`,
      )
    ).rows[0]!;
    // A second claim of the same reservation is refused by the database.
    await expect(
      db.su.query(
        `INSERT INTO model_key_run_attempts (tenant_id, company_id, run_id, group_id, group_revision,
           endpoint_id, endpoint_version, route, call_key, sequence, position, credential_ref,
           spend_key, state, reservation)
         SELECT tenant_id, company_id, run_id, group_id, group_revision, endpoint_id,
           endpoint_version, route, call_key || ':x', sequence, position, credential_ref,
           spend_key, 'claimed', 'held'
           FROM model_key_run_attempts WHERE id = $1`,
        [r.id],
      ),
    ).rejects.toThrow(/duplicate key/);
    // A finished attempt cannot be finished again or rewritten.
    await expect(
      db.su.query(
        `UPDATE model_key_run_attempts SET state = 'finished', disposition = 'ambiguous',
           reservation = 'kept' WHERE id = $1`,
        [r.id],
      ),
    ).rejects.toThrow(/claimed, then finished once/);
    await expect(
      db.su.query(`DELETE FROM model_key_run_attempts WHERE id = $1`, [r.id]),
    ).rejects.toThrow(/claimed, then finished once/);
  });
});
