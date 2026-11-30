import { describe, expect, it } from 'vitest';
import type { ModelError } from './model.js';
import { OllamaAdapter } from './ollama.js';
import { OpenAICompatibleAdapter } from './openai-compatible.js';
import {
  callBound,
  FRAMING_TOKENS,
  inputTokenCeiling,
  MAX_OUTPUT_TOKENS_PER_CALL,
  outputCeiling,
  reservationMicros,
  stepOutputAllowance,
} from './spend.js';

const pricing = { promptPer1kMicros: 2500, completionPer1kMicros: 10_000 };
const req = {
  messages: [
    { role: 'system' as const, content: 'Be brief.' },
    { role: 'user' as const, content: 'Grüße — summarise ✓' },
  ],
  tools: [{ name: 'task_details', description: 'Read the task.', parameters: { type: 'object' } }],
  timeoutMs: 1000,
  maxOutputTokens: 512,
};

describe('call bounds (ADR-0069)', () => {
  it('reserves ceil((P × promptRate + O × outputRate) / 1000) exactly, beyond 2^53', () => {
    expect(reservationMicros({ promptTokens: 1, outputTokens: 0 }, pricing)).toBe(3n);
    expect(reservationMicros({ promptTokens: 400, outputTokens: 100 }, pricing)).toBe(2000n);
    expect(
      reservationMicros(
        { promptTokens: 0, outputTokens: 4096 },
        { promptPer1kMicros: 0, completionPer1kMicros: 1000 },
      ),
    ).toBe(4096n);
    const huge = reservationMicros(
      { promptTokens: 2_000_000, outputTokens: 2_000_000 },
      { promptPer1kMicros: 1_000_000_000, completionPer1kMicros: 1_000_000_000 },
    );
    expect(huge).toBe(4_000_000_000_000n);
    expect(
      reservationMicros(
        { promptTokens: 7, outputTokens: 3 },
        { promptPer1kMicros: 0, completionPer1kMicros: 0 },
      ),
    ).toBe(0n);
  });

  it('preserves exact provider bytes for tool history, escaped text and numeric arguments', () => {
    const args = { '10': 1e-7, '2': 1e21, text: '\ud800', astral: '🚀', decimal: 0.000001 };
    const message = {
      role: 'assistant' as const,
      content: 'a\u0000b',
      toolCalls: [{ id: 'c', name: 'tool', arguments: args }],
    };
    const result = { role: 'tool' as const, name: 'tool', toolCallId: 'c', content: 'result' };
    const input = { ...req, messages: [message, result], tools: [] };
    const compatible = new OpenAICompatibleAdapter(
      'model',
      'http://localhost',
      pricing,
      undefined,
      undefined,
      true,
    );
    expect(compatible.serializeRequest(input)).toBe(
      JSON.stringify({
        model: 'model',
        stream: false,
        temperature: 0,
        seed: 7,
        store: true,
        max_tokens: 512,
        messages: [
          {
            role: 'assistant',
            content: message.content,
            tool_calls: [
              {
                id: 'c',
                type: 'function',
                function: { name: 'tool', arguments: JSON.stringify(args) },
              },
            ],
          },
          { role: 'tool', tool_call_id: 'c', content: 'result' },
        ],
      }),
    );
    expect(new OllamaAdapter('model', 'http://localhost').serializeRequest(input)).toBe(
      JSON.stringify({
        model: 'model',
        stream: false,
        think: false,
        options: { temperature: 0, seed: 7, num_predict: 512 },
        messages: [
          {
            role: 'assistant',
            content: message.content,
            tool_calls: [{ function: { name: 'tool', arguments: args } }],
          },
          { role: 'tool', content: 'result', tool_name: 'tool' },
        ],
        tools: [],
      }),
    );
  });

  it('bounds the input by the UTF-8 bytes of the exact body plus framing', () => {
    const body = '{"a":"✓"}';
    expect(inputTokenCeiling(body, 2, 1)).toBe(
      11 + FRAMING_TOKENS.base + 2 * FRAMING_TOKENS.perMessage + FRAMING_TOKENS.perTool,
    );
  });

  it('caps output at the per-call maximum and the run’s remaining tokens, never below 1', () => {
    expect(outputCeiling(100_000, 0)).toBe(MAX_OUTPUT_TOKENS_PER_CALL);
    expect(outputCeiling(10_000, 9_000)).toBe(1_000);
    expect(outputCeiling(10_000, 12_000)).toBe(1);
  });

  it('a step allowance counts the larger of the recorded and the carried usage (ADR-0119)', () => {
    expect(stepOutputAllowance(1000)).toBe(1000);
    expect(stepOutputAllowance(1000, { promptTokens: 300, completionTokens: 100 })).toBe(600);
    expect(
      stepOutputAllowance(
        1000,
        { promptTokens: 300, completionTokens: 100 },
        { promptTokens: 500, completionTokens: 100 },
      ),
    ).toBe(400);
    expect(stepOutputAllowance(100_000, null, {})).toBe(MAX_OUTPUT_TOKENS_PER_CALL);
    expect(stepOutputAllowance(1000, { promptTokens: 2000 })).toBe(1);
    expect(stepOutputAllowance(1000, { promptTokens: -5, completionTokens: Number.NaN })).toBe(
      1000,
    );
  });

  it('the OpenAI-compatible adapter is bounded: max_tokens is in the body it sends', async () => {
    let sent = '';
    const adapter = new OpenAICompatibleAdapter('m', 'http://h/v1', pricing, undefined, (async (
      _u: unknown,
      init?: RequestInit,
    ) => {
      sent = String(init?.body);
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      );
    }) as typeof fetch);
    const b = callBound(adapter, req);
    expect(b).not.toBeNull();
    expect(b!.outputTokens).toBe(512);
    expect(b!.promptTokens).toBe(inputTokenCeiling(b!.body, 2, 1));
    await adapter.chat(req);
    expect(sent).toBe(b!.body);
    expect(JSON.parse(sent)).toMatchObject({ max_tokens: 512 });
  });

  it('stored completion receipts: store is in the bounded body only when the endpoint opts in (ADR-0088)', async () => {
    const bodies: string[] = [];
    const capture = (async (_u: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(
        JSON.stringify({
          id: 'chatcmpl-1',
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      );
    }) as typeof fetch;
    const off = new OpenAICompatibleAdapter('m', 'http://h/v1', pricing, undefined, capture);
    const on = new OpenAICompatibleAdapter('m', 'http://h/v1', pricing, undefined, capture, true);
    expect(off.storeCompletions).toBe(false);
    const bOff = callBound(off, req)!;
    const bOn = callBound(on, req)!;
    expect(JSON.parse(bOff.body)).not.toHaveProperty('store');
    expect(JSON.parse(bOn.body)).toMatchObject({ store: true, max_tokens: 512 });
    // The reserved bound covers the flag's bytes: it is computed from the body actually sent.
    expect(bOn.promptTokens).toBe(bOff.promptTokens + '"store":true,'.length);
    await off.chat(req);
    await on.chat(req);
    expect(bodies).toEqual([bOff.body, bOn.body]);
  });

  it('a 4xx on an endpoint that sends store names the setting; nothing is retried', async () => {
    let n = 0;
    const rejecting = (async () => {
      n += 1;
      return new Response('{"error":"unknown parameter: store"}', { status: 400 });
    }) as typeof fetch;
    const on = new OpenAICompatibleAdapter('m', 'http://h/v1', pricing, undefined, rejecting, true);
    const e = (await on.chat(req).catch((x: unknown) => x)) as ModelError;
    expect(e.message).toMatch(/returned 400; this endpoint sends store: true/);
    expect(e.delivery).toBe('refused');
    expect(e.transient).toBe(false);
    expect(n).toBe(1);
    const off = new OpenAICompatibleAdapter('m', 'http://h/v1', pricing, undefined, rejecting);
    expect(((await off.chat(req).catch((x: unknown) => x)) as ModelError).message).toBe(
      'model endpoint returned 400',
    );
  });

  it('a call without an output ceiling is unbounded', () => {
    const noCeiling = { messages: req.messages, tools: req.tools, timeoutMs: req.timeoutMs };
    expect(
      callBound(new OpenAICompatibleAdapter('m', 'http://h/v1', pricing), noCeiling),
    ).toBeNull();
    expect(callBound(new OllamaAdapter('qwen3:4b', 'http://h'), noCeiling)).toBeNull();
  });

  it('the Ollama adapter is bounded: num_predict is in the body it sends (ADR-0119)', async () => {
    const bodies: string[] = [];
    const adapter = new OllamaAdapter('qwen3:4b', 'http://h', (async (
      _u: unknown,
      init?: RequestInit,
    ) => {
      bodies.push(String(init?.body));
      return Response.json({
        message: { content: 'ok' },
        prompt_eval_count: 3,
        eval_count: 1,
        done_reason: 'stop',
      });
    }) as typeof fetch);
    expect(adapter.boundsOutput).toBe(true);
    const b = callBound(adapter, req)!;
    expect(b.outputTokens).toBe(512);
    expect(b.promptTokens).toBe(inputTokenCeiling(b.body, 2, 1));
    await adapter.chat(req);
    expect(bodies[0]).toBe(b.body);
    // Sampling is unchanged; the allowance is the only addition.
    expect(JSON.parse(bodies[0]!)).toMatchObject({
      model: 'qwen3:4b',
      stream: false,
      think: false,
      options: { temperature: 0, seed: 7, num_predict: 512 },
    });
    // A call without an allowance sends no num_predict (the request is as before).
    await adapter.chat({ messages: req.messages, tools: [], timeoutMs: 1000 });
    expect(JSON.parse(bodies[1]!).options).toEqual({ temperature: 0, seed: 7 });
  });

  it('classifies what is known about billing when a call fails', async () => {
    const failing = (f: () => Promise<Response>) =>
      new OpenAICompatibleAdapter('m', 'http://h/v1', pricing, undefined, f as typeof fetch);
    const refused = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }),
    });
    const reset = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('socket'), { code: 'UND_ERR_SOCKET' }),
    });
    const delivery = (a: OpenAICompatibleAdapter) =>
      a.chat(req).then(
        () => 'ok',
        (e: ModelError) => e.delivery,
      );
    expect(await delivery(failing(() => Promise.reject(refused)))).toBe('not_sent');
    expect(await delivery(failing(() => Promise.reject(reset)))).toBe('unknown');
    expect(
      await delivery(failing(() => Promise.reject(new DOMException('t', 'TimeoutError')))),
    ).toBe('unknown');
    expect(await delivery(failing(async () => new Response('', { status: 429 })))).toBe('refused');
    expect(await delivery(failing(async () => new Response('', { status: 400 })))).toBe('refused');
    expect(await delivery(failing(async () => new Response('', { status: 502 })))).toBe('unknown');
    expect(await delivery(failing(async () => new Response('{bad', { status: 200 })))).toBe(
      'unknown',
    );
  });
});
