import { describe, expect, it } from 'vitest';
import type { Agent, ExecutionPolicy, ModelEndpoint } from '@aicos/contracts';
import type { z } from 'zod';
import {
  disableImpact,
  lastVerified,
  move,
  outcomeText,
  price,
  provider,
  routes,
  usable,
  routeUse,
} from './model';

const policy = (over: Partial<z.infer<typeof ExecutionPolicy>> = {}) =>
  ({
    companyId: 'c',
    isDefault: false,
    version: 4,
    allowedTools: [],
    allowedModelRoutes: ['ollama:qwen3:4b', 'openai-compatible:acme:gpt'],
    maxSteps: 8,
    maxToolCalls: 10,
    maxTotalTokens: 60000,
    maxDurationSeconds: 600,
    maxCostMicros: 1_000_000,
    routing: 'ordered',
    sandboxNetwork: 'none',
    ...over,
  }) as z.infer<typeof ExecutionPolicy>;
const agent = (name: string, modelRoutes: string[], status = 'active') =>
  ({ id: name, name, modelRoutes, status, version: 1 }) as unknown as z.infer<typeof Agent>;
const endpoint = (alias: string, prompt: number, completion: number) =>
  ({
    alias,
    pricePer1kPromptMicros: prompt,
    pricePer1kCompletionMicros: completion,
  }) as z.infer<typeof ModelEndpoint>;

describe('models page model (Cowork 07a)', () => {
  it('names configured, zero, local and unknown prices separately', () => {
    expect(price(provider('ollama:qwen3:4b', []))).toEqual({ kind: 'zero', local: true });
    const eps = [endpoint('acme', 150, 600), endpoint('free', 0, 0)];
    expect(price(provider('openai-compatible:acme:gpt', eps))).toEqual({
      kind: 'configured',
      prompt: 150,
      completion: 600,
    });
    expect(price(provider('openai-compatible:free:m', eps))).toEqual({
      kind: 'zero',
      local: false,
    });
    expect(price(provider('openai-compatible:gone:m', eps)).kind).toBe('unknown');
    expect(price(provider('test:scripted', eps)).kind).toBe('unknown');
  });

  it('explains why each route may or may not be used', () => {
    const p = policy();
    const ada = agent('Ada', ['ollama:qwen3:4b', 'ollama:llama3:8b', 'openai-compatible:acme:gpt']);
    expect(routeUse(ada, 'ollama:qwen3:4b', p)!.reason).toMatch(/^Preferred route/);
    expect(routeUse(ada, 'ollama:llama3:8b', p)!.reason).toMatch(/Not allowed by policy version 4/);
    expect(routeUse(ada, 'openai-compatible:acme:gpt', p)!.reason).toMatch(/^Fallback 3/);
    expect(routeUse(ada, 'nope:x', p)).toBeNull();
    // Ordered routing never reaches a fallback when the preferred route is not allowed.
    const rex = agent('Rex', ['ollama:llama3:8b', 'ollama:qwen3:4b']);
    expect(routeUse(rex, 'ollama:qwen3:4b', p)!.reason).toMatch(/does not reach it/);
    expect(usable(rex, p)).toEqual([]);
    expect(usable(rex, policy({ routing: 'observed' }))).toEqual(['ollama:qwen3:4b']);
    expect(
      routeUse(ada, 'ollama:qwen3:4b', policy({ isDefault: true, version: 0 }))!.reason,
    ).toMatch(/the default policy/);
  });

  it('shows which employees a disable strands', () => {
    const p = policy();
    const agents = [
      agent('Ada', ['ollama:qwen3:4b']),
      agent('Ben', ['ollama:qwen3:4b', 'openai-compatible:acme:gpt']),
      agent('Cy', ['openai-compatible:acme:gpt', 'ollama:qwen3:4b']),
      agent('Old', ['ollama:qwen3:4b'], 'retired'),
    ];
    expect(
      disableImpact('ollama:qwen3:4b', agents, p).map((i) => [i.agent.name, i.strands]),
    ).toEqual([
      ['Ada', true],
      ['Ben', true], // ordered: its preferred route is gone, so the fallback is not reached
      ['Cy', false],
    ]);
  });

  it('lists allowed routes and the denied ones employees still carry', () => {
    const r = routes(policy(), [agent('Ada', ['ollama:qwen3:4b', 'test:scripted'])]);
    expect(r).toEqual({
      allowed: ['ollama:qwen3:4b', 'openai-compatible:acme:gpt'],
      denied: ['test:scripted'],
    });
  });

  it('shows only a current receipt as verified', () => {
    const base = { agentId: 'Ada', route: 'r' } as const;
    expect(lastVerified([], 'Ada', 'r').kind).toBe('none');
    expect(lastVerified([{ ...base, current: true } as never], 'Ada', 'r').kind).toBe('current');
    expect(lastVerified([{ ...base, current: false } as never], 'Ada', 'r').kind).toBe('stale');
  });

  it('says what a completed check observed and nothing more', () => {
    expect(
      outcomeText({
        status: 'observed',
        operation: 'listModels',
        httpStatus: 200,
        modelListed: true,
        modelsReported: 1,
        latencyMs: 12,
      }),
    ).toMatch(/listed the model \(1 model reported, 12 ms\)\. Only the model list was read/);
    expect(outcomeText({ status: 'unreachable', reason: 'Timed out.' })).toBe('Timed out.');
  });

  it('moves a route by one place and ignores moves past either end', () => {
    expect(move(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c']);
    expect(move(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b']);
    const l = ['a', 'b'];
    expect(move(l, 0, -1)).toBe(l);
    expect(move(l, 1, 1)).toBe(l);
  });
});
