import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  authorizeToolCall,
  effectiveTools,
  EnvelopeRejected,
  exhaustedBudget,
  OllamaAdapter,
  parseModelRoute,
  signEnvelope,
  stripReasoning,
  TOOL_SPECS,
  modelTool,
  verifyEnvelope,
} from './index.js';

const KEY = 'k'.repeat(32);
const env = {
  runId: '7a9b96c0-54fa-4389-bd52-41e2663fa9e7',
  tenantId: '550e8400-e29b-41d4-a716-446655440000',
  exp: Math.floor(Date.now() / 1000) + 60,
};

describe('work envelope', () => {
  it('round-trips', () => expect(verifyEnvelope(signEnvelope(env, KEY), KEY)).toEqual(env));
  it('preserves original Node envelope bytes, fractional expiry and field order', () => {
    const historical = { exp: 1234.5, tenantId: env.tenantId.toUpperCase(), runId: env.runId };
    const key = 'historical-fixture-κλειδί';
    const signLegacy = (payload: string) => {
      const body = Buffer.from(payload).toString('base64url');
      return body + '.' + createHmac('sha256', key).update(body).digest('base64url');
    };
    const old = signLegacy(JSON.stringify(historical));
    expect(signEnvelope(historical, key)).toBe(old);
    expect(verifyEnvelope(old, key, 1234500)).toEqual(historical);
    expect(() => verifyEnvelope(old, key, 1234501)).toThrow('envelope expired');
    expect(() => verifyEnvelope(signLegacy('null'), key, 0)).toThrow(EnvelopeRejected);
    expect(() => verifyEnvelope(signLegacy('{'), key, 0)).toThrow('malformed envelope');
    expect(() =>
      verifyEnvelope(signLegacy(JSON.stringify({ ...historical, runId: 'bad' })), key, 0),
    ).toThrow('invalid envelope fields');
  });
  it('rejects tampering, wrong key and expiry', () => {
    const t = signEnvelope(env, KEY);
    const forged = `${Buffer.from(JSON.stringify({ ...env, tenantId: '00000000-0000-4000-8000-000000000000' })).toString('base64url')}.${t.split('.')[1]}`;
    expect(() => verifyEnvelope(forged, KEY)).toThrow(EnvelopeRejected);
    expect(() => verifyEnvelope(t, 'x'.repeat(32))).toThrow(EnvelopeRejected);
    expect(() => verifyEnvelope(signEnvelope({ ...env, exp: 1 }, KEY), KEY)).toThrow(/expired/);
    expect(() => verifyEnvelope('garbage', KEY)).toThrow(EnvelopeRejected);
  });
});

describe('capability policy', () => {
  it('is the intersection of agent grants, company policy and implementation', () => {
    expect(
      effectiveTools(
        ['catalog_search', 'task_details', 'deploy'],
        ['catalog_search', 'deploy'],
        ['catalog_search', 'task_details'],
      ),
    ).toEqual(['catalog_search']);
  });
  it('refuses a high-risk tool that has no approval path, and wires every high tool to one', () => {
    const catalog = {
      merge_now: { risk: 'high' as const },
      ask_merge: { risk: 'high' as const, approvalAction: 'pull_request.merge' },
    };
    expect(authorizeToolCall('merge_now', ['merge_now'], catalog)).toMatchObject({
      allowed: false,
      reason: expect.stringMatching(/no approval path/),
    });
    expect(authorizeToolCall('ask_merge', ['ask_merge'], catalog)).toEqual({ allowed: true });
    for (const spec of Object.values(TOOL_SPECS)) {
      if (spec.risk === 'high')
        expect(spec.approvalAction, spec.name).toMatch(/^[a-z_]+\.[a-z_]+$/);
      else expect(spec.approvalAction, spec.name).toBeUndefined();
    }
    // The model never sees risk metadata.
    expect(Object.keys(modelTool(TOOL_SPECS.request_pull_request_merge!)).sort()).toEqual([
      'description',
      'name',
      'parameters',
    ]);
  });
  it('denies anything outside the effective set, including invented names', () => {
    expect(authorizeToolCall('catalog_search', ['catalog_search'], TOOL_SPECS)).toEqual({
      allowed: true,
    });
    expect(authorizeToolCall('task_details', ['catalog_search'], TOOL_SPECS)).toMatchObject({
      allowed: false,
    });
    expect(authorizeToolCall('shell_exec', ['catalog_search'], TOOL_SPECS)).toMatchObject({
      allowed: false,
    });
    // Granted but unknown to the catalog: refused (fail closed).
    expect(authorizeToolCall('shell_exec', ['shell_exec'], TOOL_SPECS)).toMatchObject({
      allowed: false,
      reason: expect.stringMatching(/not in the tool catalog/),
    });
  });
});

describe('budgets', () => {
  const limits = {
    maxSteps: 3,
    maxToolCalls: 2,
    maxTotalTokens: 1000,
    maxDurationSeconds: 10,
    maxCostMicros: 500,
  };
  it('detects each exhausted budget', () => {
    const u = { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 };
    expect(exhaustedBudget(u, limits, 0)).toBeNull();
    expect(exhaustedBudget({ ...u, steps: 3 }, limits, 0)).toMatch(/step/);
    expect(exhaustedBudget({ ...u, promptTokens: 600, completionTokens: 400 }, limits, 0)).toMatch(
      /token/,
    );
    expect(exhaustedBudget(u, limits, 10_000)).toMatch(/duration/);
    expect(exhaustedBudget({ ...u, costMicros: 499 }, limits, 0)).toBeNull();
    expect(exhaustedBudget({ ...u, costMicros: 500 }, limits, 0)).toMatch(/cost limit of 500/);
  });
  it('a zero cost budget never stops free models and stops after one paid step', () => {
    const zero = { ...limits, maxCostMicros: 0 };
    const u = { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 };
    expect(exhaustedBudget(u, zero, 0)).toBeNull();
    expect(exhaustedBudget({ ...u, costMicros: 1 }, zero, 0)).toMatch(/cost/);
  });
});

describe('model adapter', () => {
  it('parses routes', () => {
    expect(parseModelRoute('ollama:qwen3:4b')).toEqual({ provider: 'ollama', model: 'qwen3:4b' });
    expect(() => parseModelRoute('nope')).toThrow();
  });
  it('strips reasoning blocks', () => {
    expect(stripReasoning('<think>hmm</think>\n\nAnswer')).toBe('Answer');
    expect(stripReasoning('leaked reasoning\n</think>\n\nAnswer')).toBe('Answer');
  });
  it('maps Ollama tool calls and usage; classifies failures', async () => {
    const ok = new OllamaAdapter('qwen3:4b', 'http://ollama', async () =>
      Response.json({
        message: {
          content: '',
          tool_calls: [
            { id: 'c1', function: { name: 'catalog_search', arguments: { query: 'orders' } } },
          ],
        },
        prompt_eval_count: 10,
        eval_count: 5,
        total_duration: 2e6,
      }),
    );
    expect(await ok.chat({ messages: [], tools: [], timeoutMs: 1000 })).toEqual({
      content: '',
      toolCalls: [{ id: 'c1', name: 'catalog_search', arguments: { query: 'orders' } }],
      promptTokens: 10,
      completionTokens: 5,
      durationMs: 2,
    });
    const down = new OllamaAdapter(
      'm',
      'http://ollama',
      async () => new Response('x', { status: 503 }),
    );
    await expect(down.chat({ messages: [], tools: [], timeoutMs: 1000 })).rejects.toMatchObject({
      transient: true,
    });
    const bad = new OllamaAdapter(
      'm',
      'http://ollama',
      async () => new Response('x', { status: 404 }),
    );
    await expect(bad.chat({ messages: [], tools: [], timeoutMs: 1000 })).rejects.toMatchObject({
      transient: false,
    });
  });
});
