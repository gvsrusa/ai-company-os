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

  it('an adapter without an enforced output ceiling, or a call without one, is unbounded', () => {
    expect(callBound(new OllamaAdapter('qwen3:4b', 'http://h'), req)).toBeNull();
    const adapter = new OpenAICompatibleAdapter('m', 'http://h/v1', pricing);
    const noCeiling = { messages: req.messages, tools: req.tools, timeoutMs: req.timeoutMs };
    expect(callBound(adapter, noCeiling)).toBeNull();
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
