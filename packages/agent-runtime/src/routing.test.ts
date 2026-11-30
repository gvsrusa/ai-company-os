import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import {
  AGENT_RUNTIME_VERSION,
  callCostMicros,
  MODEL_STEP_ATTEMPTS,
  ModelError,
  modelStepSeqs,
  nextFallback,
  OllamaAdapter,
  OpenAICompatibleAdapter,
  orderRoutes,
  parseOpenAICompatibleRoute,
  type RouteStats,
} from './index.js';

const stat = (route: string, over: Partial<RouteStats> = {}): RouteStats => ({
  route,
  samples: 50,
  successRate: 1,
  p50LatencyMs: 100,
  meanCostMicros: 0,
  ...over,
});

describe('route ordering (RUN-009)', () => {
  const routes = ['a:m', 'b:m', 'c:m'];
  it('keeps the configured order in ordered mode, whatever the statistics say', () => {
    expect(orderRoutes(routes, 'ordered', [stat('c:m'), stat('a:m', { successRate: 0 })])).toEqual(
      routes,
    );
  });
  it('ranks by success rate, then median latency, then cost', () => {
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { successRate: 0.8 }),
        stat('b:m', { successRate: 1, p50LatencyMs: 300 }),
        stat('c:m', { successRate: 1, p50LatencyMs: 200 }),
      ]),
    ).toEqual(['c:m', 'b:m', 'a:m']);
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { meanCostMicros: 30 }),
        stat('b:m', { meanCostMicros: 10 }),
        stat('c:m', { meanCostMicros: 20 }),
      ]),
    ).toEqual(['b:m', 'c:m', 'a:m']);
  });
  it('ranks a route with no successful call (no latency) after one that answers', () => {
    expect(
      orderRoutes(['a:m', 'b:m'], 'observed', [
        stat('a:m', { successRate: 0, p50LatencyMs: null }),
        stat('b:m', { successRate: 0, p50LatencyMs: 900 }),
      ]),
    ).toEqual(['b:m', 'a:m']);
  });
  it('keeps routes with fewer than 5 samples at their configured position', () => {
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { successRate: 0.1 }),
        stat('b:m', { samples: 4, successRate: 1 }),
        stat('c:m', { successRate: 0.9 }),
      ]),
    ).toEqual(['c:m', 'b:m', 'a:m']);
    expect(orderRoutes(routes, 'observed', [])).toEqual(routes);
  });
  it('deduplicates routes and uses the latest observation for the same name', () => {
    const name = 'route-\ud800';
    expect(
      orderRoutes([name, 'idle', 'b', name], 'observed', [
        stat(name),
        stat('b', { successRate: 0.5 }),
        stat(name, { successRate: 0 }),
      ]),
    ).toEqual(['b', 'idle', name]);
    expect(nextFallback(['b', name], 0, [])).toEqual({
      fallback: false,
      reason: `the next route ${name} is not allowed by the execution policy`,
    });
  });

  it('keeps the configured order on ties', () => {
    expect(
      orderRoutes(
        routes,
        'observed',
        routes.map((r) => stat(r)),
      ),
    ).toEqual(routes);
  });
});

describe('review-aware ordering (RUN-009)', () => {
  const routes = ['a:m', 'b:m', 'c:m'];
  it('ranks by review acceptance rate before success rate once 5 reviews exist', () => {
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { successRate: 1, reviewSamples: 5, reviewAcceptRate: 0.2 }),
        stat('b:m', { successRate: 0.7, reviewSamples: 5, reviewAcceptRate: 1 }),
        stat('c:m', { successRate: 0.9, reviewSamples: 8, reviewAcceptRate: 0.6 }),
      ]),
    ).toEqual(['b:m', 'c:m', 'a:m']);
  });
  it('ignores a review rate backed by fewer than 5 reviews', () => {
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { successRate: 0.8, reviewSamples: 4, reviewAcceptRate: 1 }),
        stat('b:m', { successRate: 1, reviewSamples: 4, reviewAcceptRate: 0 }),
        stat('c:m', { successRate: 0.9 }),
      ]),
    ).toEqual(['b:m', 'c:m', 'a:m']);
  });
  it('treats unreviewed routes as neutral against reviewed ones, transitively', () => {
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { successRate: 0.1, reviewSamples: 5, reviewAcceptRate: 0.9 }),
        stat('b:m', { successRate: 1 }),
        stat('c:m', { successRate: 1, reviewSamples: 5, reviewAcceptRate: 0.1 }),
      ]),
    ).toEqual(['a:m', 'b:m', 'c:m']);
  });
  it('falls through to success rate, latency and cost on equal review rates, then keeps order', () => {
    const same = { reviewSamples: 5, reviewAcceptRate: 0.8 };
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { ...same, p50LatencyMs: 300 }),
        stat('b:m', { ...same, p50LatencyMs: 100 }),
        stat('c:m', { ...same, p50LatencyMs: 100 }),
      ]),
    ).toEqual(['b:m', 'c:m', 'a:m']);
  });
  it('never reorders in ordered mode and never ranks a route under 5 call samples', () => {
    expect(
      orderRoutes(routes, 'observed', [
        stat('a:m', { samples: 4, reviewSamples: 9, reviewAcceptRate: 0 }),
        stat('b:m', { reviewSamples: 9, reviewAcceptRate: 1 }),
      ]),
    ).toEqual(['a:m', 'b:m', 'c:m']);
  });
});

describe('fallback (RUN-008, NFR-010)', () => {
  it('moves only to the next route, and only when the policy allows it', () => {
    expect(nextFallback(['a:m', 'b:m'], 0, ['a:m', 'b:m'])).toEqual({
      fallback: true,
      index: 1,
      route: 'b:m',
    });
    expect(nextFallback(['a:m', 'b:m', 'c:m'], 0, ['a:m', 'c:m'])).toMatchObject({
      fallback: false,
      reason: expect.stringMatching(/b:m is not allowed/),
    });
    expect(nextFallback(['a:m'], 0, ['a:m'])).toMatchObject({ fallback: false });
  });
});

describe('cost (RUN-003, OPS-002)', () => {
  it('computes integer micro-dollars, rounded up', () => {
    expect(
      callCostMicros(
        { promptTokens: 100, completionTokens: 20 },
        { promptPer1kMicros: 1000, completionPer1kMicros: 5000 },
      ),
    ).toBe(200);
    expect(
      callCostMicros(
        { promptTokens: 1, completionTokens: 0 },
        { promptPer1kMicros: 1, completionPer1kMicros: 0 },
      ),
    ).toBe(1);
  });
  it('declares local Ollama inference free, explicitly', () => {
    expect(new OllamaAdapter('m', 'http://x').pricing).toEqual({
      promptPer1kMicros: 0,
      completionPer1kMicros: 0,
    });
  });
  it('records the package version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(AGENT_RUNTIME_VERSION).toBe(`${pkg.name}@${pkg.version}`);
  });
});

describe('OpenAI-compatible adapter (RUN-007)', () => {
  const price = { promptPer1kMicros: 1, completionPer1kMicros: 2 };
  it('parses its route form', () => {
    expect(parseOpenAICompatibleRoute('openai-compatible:local:qwen3:4b')).toEqual({
      alias: 'local',
      model: 'qwen3:4b',
    });
    expect(parseOpenAICompatibleRoute('ollama:qwen3:4b')).toBeNull();
    expect(parseOpenAICompatibleRoute('openai-compatible:BAD:m')).toBeNull();
  });
  it('sends chat completions with tools and maps tool calls and usage', async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const a = new OpenAICompatibleAdapter(
      'm1',
      'https://llm.example/v1',
      price,
      'sk-secret',
      async (url, init) => {
        seen = { url: String(url), init: init! };
        return Response.json({
          choices: [
            {
              message: {
                content: '<think>x</think>ok',
                tool_calls: [
                  {
                    id: 'c9',
                    type: 'function',
                    function: { name: 'catalog_search', arguments: '{"query":"orders"}' },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 12, completion_tokens: 3 },
        });
      },
    );
    const r = await a.chat({
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'task_details', arguments: {} }],
        },
        { role: 'tool', toolCallId: 'c1', name: 'task_details', content: 'data' },
      ],
      tools: [{ name: 'catalog_search', description: 'd', parameters: { type: 'object' } }],
      timeoutMs: 1000,
    });
    expect(r).toMatchObject({
      content: 'ok',
      toolCalls: [{ id: 'c9', name: 'catalog_search', arguments: { query: 'orders' } }],
      promptTokens: 12,
      completionTokens: 3,
    });
    expect(seen?.url).toBe('https://llm.example/v1/chat/completions');
    expect((seen?.init.headers as Record<string, string>).authorization).toBe('Bearer sk-secret');
    const body = JSON.parse(String(seen?.init.body));
    expect(body.model).toBe('m1');
    expect(body.tools[0]).toEqual({
      type: 'function',
      function: { name: 'catalog_search', description: 'd', parameters: { type: 'object' } },
    });
    expect(body.messages[1].tool_calls[0]).toEqual({
      id: 'c1',
      type: 'function',
      function: { name: 'task_details', arguments: '{}' },
    });
    expect(body.messages[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'data' });
  });
  it('classifies unavailability as transient and refusals as permanent, without the key', async () => {
    const at = (status: number) =>
      new OpenAICompatibleAdapter(
        'm',
        'https://x/v1',
        price,
        'sk-secret',
        async () => new Response('nope sk-secret', { status }),
      ).chat({ messages: [], tools: [], timeoutMs: 1000 });
    for (const s of [500, 503, 429]) await expect(at(s)).rejects.toMatchObject({ transient: true });
    for (const s of [400, 401, 403, 404, 422])
      await expect(at(s)).rejects.toMatchObject({ transient: false });
    const refused = new OpenAICompatibleAdapter('m', 'http://127.0.0.1:9/v1', price);
    const e = await refused
      .chat({ messages: [], tools: [], timeoutMs: 2000 })
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ModelError);
    expect(e).toMatchObject({ transient: true });
    await at(401).catch((x: Error) => expect(x.message).not.toContain('sk-secret'));
  });
});

describe('OpenAI-compatible adapter hardening (review fix round 1)', () => {
  const free = { promptPer1kMicros: 0, completionPer1kMicros: 0 };
  const reply = (message: unknown, usage?: unknown) => async () =>
    Response.json({ choices: [{ message }], ...(usage ? { usage } : {}) });

  it('never follows a redirect to another host (SSRF), and does not treat it as an outage', async () => {
    let otherHostHit = false;
    const other = createServer((_q, r) => {
      otherHostHit = true;
      r.end('{}');
    }).listen(0, '127.0.0.1');
    await new Promise((r) => other.once('listening', r));
    const target = `http://localhost:${(other.address() as AddressInfo).port}/v1/chat/completions`;
    const redirecting = createServer((_q, r) => {
      r.writeHead(307, { location: target });
      r.end();
    }).listen(0, '127.0.0.1');
    await new Promise((r) => redirecting.once('listening', r));
    try {
      const a = new OpenAICompatibleAdapter(
        'm',
        `http://127.0.0.1:${(redirecting.address() as AddressInfo).port}/v1`,
        free,
        'sk-secret',
      );
      const e = await a.chat({ messages: [], tools: [], timeoutMs: 2000 }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ModelError);
      expect(e).toMatchObject({ transient: false, message: expect.stringMatching(/redirect/) });
      expect(otherHostHit).toBe(false);
    } finally {
      redirecting.close();
      other.close();
    }
  });

  it('cancels the in-flight native socket without retrying an ambiguous model call', async () => {
    const arrived = Promise.withResolvers<undefined>();
    const closed = Promise.withResolvers<undefined>();
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      res.once('close', () => closed.resolve(undefined));
      arrived.resolve(undefined);
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const adapter = new OpenAICompatibleAdapter(
        'm',
        `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
        free,
      );
      const controller = new AbortController();
      const result = adapter.chat({
        messages: [],
        tools: [],
        timeoutMs: 5000,
        signal: controller.signal,
      });
      await arrived.promise;
      controller.abort();
      await expect(result).rejects.toMatchObject({
        message: 'model endpoint unreachable: AbortError',
        delivery: 'unknown',
        transient: true,
      });
      await closed.promise;
      expect(requests).toBe(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('preserves a redirected Ollama POST and decodes its compressed answer', async () => {
    let finalBody = '';
    const server = createServer(async (req, res) => {
      if (req.url === '/api/chat') {
        res.writeHead(307, { location: '/local/chat' });
        res.end();
        return;
      }
      for await (const chunk of req) finalBody += String(chunk);
      res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
      res.end(
        gzipSync(JSON.stringify({ message: { content: 'local answer' }, done_reason: 'stop' })),
      );
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const adapter = new OllamaAdapter(
        'm',
        `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      );
      const req = { messages: [], tools: [], timeoutMs: 5000, maxOutputTokens: 128 };
      expect(await adapter.chat(req)).toMatchObject({
        content: 'local answer',
        finishReason: 'stop',
      });
      expect(finalBody).toBe(adapter.serializeRequest(req));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('flags malformed tool-call arguments instead of inventing them', async () => {
    const a = new OpenAICompatibleAdapter(
      'm',
      'https://x/v1',
      free,
      undefined,
      reply(
        {
          content: '',
          tool_calls: [
            { id: 'a', function: { name: 'task_details', arguments: '{not json' } },
            { id: 'b', function: { name: 'task_details', arguments: '[1,2]' } },
            { id: 'c', function: { name: 'task_details', arguments: '{"x":1}' } },
          ],
        },
        { prompt_tokens: 1, completion_tokens: 1 },
      ),
    );
    const r = await a.chat({ messages: [], tools: [], timeoutMs: 1000 });
    expect(r.toolCalls).toEqual([
      {
        id: 'a',
        name: 'task_details',
        arguments: {},
        invalid: 'the tool-call arguments are not valid JSON',
      },
      {
        id: 'b',
        name: 'task_details',
        arguments: {},
        invalid: 'the tool-call arguments are not a JSON object',
      },
      { id: 'c', name: 'task_details', arguments: { x: 1 } },
    ]);
  });

  it('refuses a priced response without usage; a free one records that usage was unreported', async () => {
    const priced = new OpenAICompatibleAdapter(
      'm',
      'https://x/v1',
      { promptPer1kMicros: 5, completionPer1kMicros: 0 },
      undefined,
      reply({ content: 'hi' }),
    );
    await expect(priced.chat({ messages: [], tools: [], timeoutMs: 1000 })).rejects.toMatchObject({
      transient: false,
      message: expect.stringMatching(/no token usage/),
    });
    const freeRoute = new OpenAICompatibleAdapter(
      'm',
      'https://x/v1',
      free,
      undefined,
      reply({ content: 'hi' }),
    );
    expect(await freeRoute.chat({ messages: [], tools: [], timeoutMs: 1000 })).toMatchObject({
      promptTokens: 0,
      completionTokens: 0,
      usageReported: false,
    });
  });
});

describe('model step sequence numbers (NFR-010)', () => {
  it('gives every retry attempt its own fallback/failure slots, all before completion', () => {
    const used = new Set<number>();
    for (let attempt = 1; attempt <= MODEL_STEP_ATTEMPTS; attempt++) {
      const s = modelStepSeqs(100, attempt);
      for (const n of [s.first, s.second]) {
        expect(used.has(n)).toBe(false);
        used.add(n);
        expect(n).toBeGreaterThan(s.requested);
        expect(n).toBeLessThan(s.completed);
      }
    }
    expect(modelStepSeqs(100, 1).completed).toBe(modelStepSeqs(100, 3).completed);
  });
});
