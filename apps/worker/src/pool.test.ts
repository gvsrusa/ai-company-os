import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { modelRegistry } from './models.js';
import { createPoolActivities } from './pool.js';
import { PoolModelOutcome, PoolWorkspaceToolResult } from './pool-contract.js';
import { loadPrivateWorkerEnv } from './private-env.js';
import { FixedTestModel, withTestModel } from './test-model.js';

const TENANT = '550e8400-e29b-41d4-a716-446655440000';
const OTHER = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const RUN = '0f8fad5b-d9cb-469f-a165-70867728950e';
const token = `aicos_pool_${'A'.repeat(43)}`;
const base = { PRIVATE_POOL_TOKEN: token, AICOS_API_URL: 'http://127.0.0.1:4000' };

describe('private worker configuration (RUN-012)', () => {
  it('starts with a pool token and the control plane URL only', () => {
    const env = loadPrivateWorkerEnv(base);
    expect(env).toMatchObject({
      TEMPORAL_ADDRESS: '127.0.0.1:7233',
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: 'true',
    });
    expect(() => loadPrivateWorkerEnv({ ...base, PRIVATE_POOL_TOKEN: 'x' })).toThrow(/aicos_pool_/);
  });
  it('refuses database credentials and the envelope key', () => {
    for (const k of ['WORKER_DATABASE_URL', 'DATABASE_URL', 'WORKER_ENVELOPE_KEY'])
      expect(() => loadPrivateWorkerEnv({ ...base, [k]: 'x' }), k).toThrow(/must not be set/);
  });
  it('refuses the test-only model and plain http in production', () => {
    expect(() =>
      loadPrivateWorkerEnv({
        ...base,
        AICOS_API_URL: 'https://api.example',
        NODE_ENV: 'production',
        AICOS_PRIVATE_POOL_TEST_MODEL: 'scripted:x',
      }),
    ).toThrow(/test-only/);
    expect(() => loadPrivateWorkerEnv({ ...base, NODE_ENV: 'production' })).toThrow(/https/);
    expect(
      loadPrivateWorkerEnv({ ...base, AICOS_PRIVATE_POOL_TEST_MODEL: 'scripted:hi' })
        .AICOS_PRIVATE_POOL_TEST_MODEL,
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
    ).rejects.toMatchObject({ type: 'PoolTenantMismatch', nonRetryable: true });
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
