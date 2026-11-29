import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { modelRegistry } from './models.js';
import type { ModelAdapter, ModelRequest } from '@aicos/agent-runtime';
import { createPoolActivities, poolJobHandler, PoolJobError, poolOutputAllowance } from './pool.js';
import { poolOf, type Deps } from './activities.js';
import { loadWorkerEnv } from './env.js';
import {
  PoolModelInput,
  PoolModelOutcome,
  PoolWorkspaceToolResult,
  publicationProblem,
} from './pool-contract.js';
import { loadPrivateWorkerEnv } from './private-env.js';
import { FixedTestModel, withTestModel } from './test-model.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const OTHER = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const RUN = '0f8fad5b-d9cb-469f-a165-70867728950e';
const token = `aicos_pool_${'A'.repeat(43)}`;
const base = { PRIVATE_POOL_TOKEN: token, AICOS_API_URL: 'http://127.0.0.1:4000' };
const prod = { ...base, AICOS_API_URL: 'https://api.example', NODE_ENV: 'production' };

describe('private worker configuration (RUN-012)', () => {
  it('starts with a pool token and the control plane URL only (development)', () => {
    const env = loadPrivateWorkerEnv({ ...base, NODE_ENV: 'development' });
    expect(env).toMatchObject({ ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true', POOL_CONCURRENCY: 4 });
    // No Temporal connection exists (ADR-0046): Temporal settings are not part of it.
    expect(env).not.toHaveProperty('TEMPORAL_ADDRESS');
    expect(() =>
      loadPrivateWorkerEnv({ ...base, NODE_ENV: 'test', PRIVATE_POOL_TOKEN: 'x' }),
    ).toThrow(/aicos_pool_/);
  });
  it('refuses database credentials and the envelope key', () => {
    for (const k of ['WORKER_DATABASE_URL', 'DATABASE_URL', 'WORKER_ENVELOPE_KEY'])
      expect(() => loadPrivateWorkerEnv({ ...prod, [k]: 'x' }), k).toThrow(/must not be set/);
  });
  it('needs only HTTPS and the pool token in production (no Temporal mTLS; unset NODE_ENV = production)', () => {
    expect(loadPrivateWorkerEnv(prod).NODE_ENV).toBe('production');
    const unset: Record<string, string> = { ...prod };
    delete unset.NODE_ENV;
    expect(loadPrivateWorkerEnv(unset).NODE_ENV).toBe('production');
    expect(() => loadPrivateWorkerEnv({ ...unset, AICOS_API_URL: 'http://api.example' })).toThrow(
      /https/,
    );
  });
  it('allows plain http only to a loopback host or in development/test', () => {
    expect(() =>
      loadPrivateWorkerEnv({ ...prod, AICOS_API_URL: 'http://api.example:4000' }),
    ).toThrow(/https/);
    expect(loadPrivateWorkerEnv({ ...prod, AICOS_API_URL: 'http://127.0.0.1:4000' }).NODE_ENV).toBe(
      'production',
    );
    expect(
      loadPrivateWorkerEnv({ ...base, AICOS_API_URL: 'http://api.example', NODE_ENV: 'test' })
        .AICOS_API_URL,
    ).toBe('http://api.example');
  });
  it('accepts the test-only model only when NODE_ENV=test', () => {
    for (const NODE_ENV of ['production', 'development'])
      expect(
        () =>
          loadPrivateWorkerEnv({
            ...prod,
            NODE_ENV,
            AICOS_PRIVATE_POOL_TEST_MODEL: 'scripted:x',
          }),
        NODE_ENV,
      ).toThrow(/only when NODE_ENV=test/);
    expect(
      loadPrivateWorkerEnv({
        ...base,
        NODE_ENV: 'test',
        AICOS_PRIVATE_POOL_TEST_MODEL: 'scripted:hi',
      }).AICOS_PRIVATE_POOL_TEST_MODEL,
    ).toBe('scripted:hi');
  });
  it('the test model serves only test:scripted', async () => {
    const registry = withTestModel('scripted:hello', modelRegistry('http://127.0.0.1:11434'));
    const m = registry('test:scripted', { tenantId: TENANT, endpoint: null });
    expect(m).toBeInstanceOf(FixedTestModel);
    expect((await m.chat({ messages: [], tools: [], timeoutMs: 1 })).content).toBe('hello');
    expect(registry('ollama:qwen3:4b', { tenantId: TENANT, endpoint: null }).provider).toBe(
      'ollama',
    );
    expect(() =>
      withTestModel(undefined, modelRegistry('http://127.0.0.1:11434'))('test:scripted', {
        tenantId: TENANT,
        endpoint: null,
      }),
    ).toThrow(/not available/);
  });
});

describe('pool activities', () => {
  const acts = createPoolActivities({
    tenantId: TENANT,
    modelFor: modelRegistry('http://127.0.0.1:11434'),
    log: pino({ level: 'silent' }),
  });
  const repo = (tenantId = TENANT) => ({
    tenantId,
    runId: RUN,
    owner: 'acme',
    name: 'orders',
    credentialRef: 'env:T_TOKEN',
  });

  it('refuses work for another organization and malformed input', async () => {
    await expect(
      acts.poolWorkspaceTool({ repo: repo(OTHER), name: 'workspace_list', arguments: {} }),
    ).rejects.toMatchObject({ type: 'PoolTenantMismatch', retryable: false });
    await expect(
      acts.poolWorkspaceTool({
        repo: { ...repo(), token: 'smuggled' },
        name: 'workspace_list',
        arguments: {},
      }),
    ).rejects.toMatchObject({ type: 'PoolInputInvalid' });
    await expect(
      acts.poolWorkspaceTool({ repo: repo(), name: 'shell', arguments: {} }),
    ).rejects.toMatchObject({ type: 'PoolInputInvalid' });
  });

  it('maps every job kind to its pool activity; failures are PoolJobErrors', async () => {
    const lost = { repo: repo(), name: 'workspace_list', arguments: {} };
    for (const kind of ['workspace_tool', 'run_tests'] as const)
      expect(await poolJobHandler(acts, kind)(lost, new AbortController().signal)).toEqual({
        status: 'lost',
      });
    await expect(
      poolJobHandler(acts, 'model_step')({ tenantId: OTHER }, new AbortController().signal),
    ).rejects.toBeInstanceOf(PoolJobError);
    await expect(
      poolJobHandler(acts, 'publish')({}, new AbortController().signal),
    ).rejects.toMatchObject({ type: 'PoolInputInvalid' });
  });

  it('reports a lost working copy instead of guessing', async () => {
    expect(
      await acts.poolWorkspaceTool({ repo: repo(), name: 'workspace_list', arguments: {} }),
    ).toEqual({ status: 'lost' });
  });

  it('resolves the repository credential from its own environment only', async () => {
    await expect(
      acts.poolPrepareWorkspace({ repo: repo(), baseSha: null, writes: [] }),
    ).rejects.toMatchObject({ type: 'SecretUnavailable' });
  });
});

describe('pool result re-validation', () => {
  it('rejects malformed model results', () => {
    const ok = {
      ok: true,
      adapter: { id: 'a', provider: 'p', model: 'm' },
      response: {
        content: 'x',
        toolCalls: [],
        promptTokens: 1,
        completionTokens: 1,
        durationMs: 1,
      },
      latencyMs: 1,
    };
    expect(PoolModelOutcome.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, response: { ...ok.response, promptTokens: -1 } },
      { ...ok, response: { ...ok.response, content: 3 } },
      { ...ok, response: { ...ok.response, toolCalls: [{ id: 'c', name: '', arguments: {} }] } },
      { ...ok, response: { ...ok.response, toolCalls: [{ id: 'c', name: 'x', arguments: [] }] } },
      { ...ok, costMicros: 0 },
      { ok: false, transient: 'yes', error: 'x', latencyMs: 1 },
    ])
      expect(PoolModelOutcome.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it('caps tool-call arguments at 64 KB serialized and 8 levels deep', () => {
    const outcome = (args: Record<string, unknown>) => ({
      ok: true,
      adapter: { id: 'a', provider: 'p', model: 'm' },
      response: {
        content: '',
        toolCalls: [{ id: 'c', name: 'workspace_write', arguments: args }],
        promptTokens: 1,
        completionTokens: 1,
        durationMs: 1,
      },
      latencyMs: 1,
    });
    const nest = (n: number): Record<string, unknown> => (n === 0 ? {} : { a: nest(n - 1) });
    expect(PoolModelOutcome.safeParse(outcome({ content: 'x'.repeat(60_000) })).success).toBe(true);
    expect(PoolModelOutcome.safeParse(outcome({ content: 'x'.repeat(70_000) })).success).toBe(
      false,
    );
    expect(PoolModelOutcome.safeParse(outcome(nest(7))).success).toBe(true);
    expect(PoolModelOutcome.safeParse(outcome(nest(8))).success).toBe(false);
    expect(PoolModelOutcome.safeParse(outcome(nest(5000))).success).toBe(false);
    // Far deeper than any stack could serialize: must be rejected by the depth check without
    // the size check ever running JSON.stringify (a RangeError would escape safeParse).
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 200_000; i++) deep = { a: deep };
    expect(PoolModelOutcome.safeParse(outcome(deep)).success).toBe(false);
  });
  it('accepts a publication only for an open PR in the run repository on github.com', () => {
    const repo = { owner: 'acme', name: 'orders' };
    const pr = { url: 'https://github.com/acme/orders/pull/7', number: 7, state: 'open' };
    expect(publicationProblem(pr, repo)).toBeNull();
    expect(
      publicationProblem({ ...pr, url: 'https://github.com/ACME/Orders/pull/7' }, repo),
    ).toBeNull();
    for (const bad of [
      { ...pr, url: 'https://evil.example/acme/orders/pull/7' },
      { ...pr, url: 'https://github.com/other/acme/orders/pull/7' },
      { ...pr, url: 'https://github.com/acme/orders/pull/8' },
      { ...pr, state: 'closed' },
      { ...pr, state: 'merged' },
    ])
      expect(publicationProblem(bad, repo), JSON.stringify(bad)).not.toBeNull();
  });
  it('rejects workspace results that escape the workspace or exceed limits', () => {
    expect(PoolWorkspaceToolResult.safeParse({ status: 'written', path: 'a/b.txt' }).success).toBe(
      true,
    );
    for (const bad of [
      { status: 'written', path: '../etc/passwd' },
      { status: 'written', path: '/etc/passwd' },
      { status: 'read', path: 'a', content: 'x'.repeat(200_001) },
      { status: 'listed', files: ['ok', '../x'] },
      { status: 'tested', sandbox: { exitCode: 0, stdout: '', stderr: '', timedOut: false } },
    ])
      expect(PoolWorkspaceToolResult.safeParse(bad).success, JSON.stringify(bad).slice(0, 80)).toBe(
        false,
      );
  });
});

describe('platform-side pool check (WORKER_POOLS_ENABLED)', () => {
  it('refuses a pool run with PoolUnavailable when pools are disabled, before any query', async () => {
    const noDb = new Proxy(
      {},
      {
        get: () => {
          throw new Error('no query expected');
        },
      },
    );
    await expect(
      poolOf(noDb as never, { poolsEnabled: false } as Deps, {
        worker_pool_id: RUN,
        company_id: TENANT,
      }),
    ).rejects.toMatchObject({ type: 'PoolUnavailable', nonRetryable: true });
    // Platform runs (no pool) are unaffected.
    expect(
      await poolOf(noDb as never, { poolsEnabled: false } as Deps, {
        worker_pool_id: null,
        company_id: TENANT,
      }),
    ).toBeNull();
  });
  it('the platform worker enables pools by default only for NODE_ENV development or test', () => {
    const w = {
      WORKER_DATABASE_URL: 'postgres://aicos_worker:pw@localhost:5432/aicos',
      WORKER_ENVELOPE_KEY: 'w'.repeat(32),
      RELAY_DATABASE_URL: 'postgres://app_runtime:pw@localhost:5432/aicos',
    };
    expect(loadWorkerEnv(w).WORKER_POOLS_ENABLED).toBe(false);
    expect(loadWorkerEnv({ ...w, NODE_ENV: 'production' }).WORKER_POOLS_ENABLED).toBe(false);
    expect(loadWorkerEnv({ ...w, NODE_ENV: 'development' }).WORKER_POOLS_ENABLED).toBe(true);
    expect(loadWorkerEnv({ ...w, NODE_ENV: 'test' }).WORKER_POOLS_ENABLED).toBe(true);
  });
  it('requires the outbox relay connection when NODE_ENV is production or unset (ADR-0036)', () => {
    const w = {
      WORKER_DATABASE_URL: 'postgres://aicos_worker:pw@localhost:5432/aicos',
      WORKER_ENVELOPE_KEY: 'w'.repeat(32),
    };
    expect(() => loadWorkerEnv(w)).toThrow(/RELAY_DATABASE_URL/);
    expect(() => loadWorkerEnv({ ...w, NODE_ENV: 'production' })).toThrow(/RELAY_DATABASE_URL/);
    expect(loadWorkerEnv({ ...w, NODE_ENV: 'development' }).RELAY_DATABASE_URL).toBeUndefined();
    expect(() =>
      loadWorkerEnv({
        ...w,
        NODE_ENV: 'production',
        RELAY_DATABASE_URL: 'postgres://aicos_owner:pw@localhost:5432/aicos',
      }),
    ).toThrow(/app_runtime/);
  });
});

describe('output allowance on pool model calls (ADR-0119)', () => {
  const seen: ModelRequest[] = [];
  const recorder: ModelAdapter = {
    id: 'rec@1',
    provider: 'test',
    model: 'rec',
    pricing: { promptPer1kMicros: 0, completionPer1kMicros: 0 },
    boundsOutput: true,
    async chat(req) {
      seen.push(req);
      return { content: 'ok', toolCalls: [], promptTokens: 1, completionTokens: 1, durationMs: 1 };
    },
  };
  const job = {
    tenantId: TENANT,
    runId: RUN,
    route: 'test:rec',
    endpoint: null,
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
  };
  const pool = (maxOutputTokens?: number) =>
    createPoolActivities({
      tenantId: TENANT,
      modelFor: () => recorder,
      log: pino({ level: 'silent' }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    });
  const signal = new AbortController().signal;

  it('sends the platform allowance, or the pool cap when it is smaller', async () => {
    seen.length = 0;
    await pool().poolModelCall({ ...job, maxOutputTokens: 600 }, signal);
    await pool(200).poolModelCall({ ...job, maxOutputTokens: 600 }, signal);
    await pool(2000).poolModelCall({ ...job, maxOutputTokens: 600 }, signal);
    expect(seen.map((r) => r.maxOutputTokens)).toEqual([600, 200, 600]);
  });

  it('a job from a platform that sends no allowance is served as before (or at the pool cap)', async () => {
    seen.length = 0;
    await pool().poolModelCall(job, signal);
    await pool(300).poolModelCall(job, signal);
    expect(seen[0]).not.toHaveProperty('maxOutputTokens');
    expect(seen[1]!.maxOutputTokens).toBe(300);
    expect(poolOutputAllowance(undefined, undefined)).toBeUndefined();
    expect(poolOutputAllowance(5, 4)).toBe(4);
  });

  it('refuses an allowance outside 1..4096', () => {
    for (const v of [0, -1, 1.5, 4097, '10'])
      expect(PoolModelInput.safeParse({ ...job, maxOutputTokens: v }).success, String(v)).toBe(
        false,
      );
    expect(PoolModelInput.safeParse({ ...job, maxOutputTokens: 4096 }).success).toBe(true);
  });

  it('an input schema without the field (every earlier worker) refuses such a job', () => {
    const legacy = PoolModelInput.omit({ maxOutputTokens: true }).strict();
    const r = legacy.safeParse({ ...job, maxOutputTokens: 600 });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain('maxOutputTokens');
    expect(legacy.safeParse(job).success).toBe(true);
  });

  it('the private worker accepts its own cap within 1..4096 only', () => {
    expect(
      loadPrivateWorkerEnv({ ...base, NODE_ENV: 'test', PRIVATE_POOL_MAX_OUTPUT_TOKENS: '256' })
        .PRIVATE_POOL_MAX_OUTPUT_TOKENS,
    ).toBe(256);
    expect(loadPrivateWorkerEnv({ ...base, NODE_ENV: 'test' }).PRIVATE_POOL_MAX_OUTPUT_TOKENS).toBe(
      undefined,
    );
    for (const v of ['0', '4097', 'x'])
      expect(() =>
        loadPrivateWorkerEnv({ ...base, NODE_ENV: 'test', PRIVATE_POOL_MAX_OUTPUT_TOKENS: v }),
      ).toThrow(/PRIVATE_POOL_MAX_OUTPUT_TOKENS/);
  });
});
