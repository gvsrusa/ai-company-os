import { describe, expect, it } from 'vitest';
import { ModelError } from './model.js';
import { OpenAICompatibleAdapter } from './openai-compatible.js';
import { parseUsageRecord, retrieveChatCompletionUsage, sameModel } from './usage-record.js';

/**
 * Retained provider receipt: the `chat.completion` object OpenAI's "Retrieve chat completion"
 * (`GET /v1/chat/completions/{completion_id}`) returns for a stored completion, as published in
 * its API reference. This is the evidence format ADR-0083 accepts.
 */
const RECEIPT = {
  object: 'chat.completion',
  id: 'chatcmpl-abc123',
  model: 'gpt-4o-2024-08-06',
  created: 1738960610,
  request_id: 'req_ded8ab984ec4bf840f37566c1011c417',
  tool_choice: null,
  usage: { total_tokens: 31, completion_tokens: 18, prompt_tokens: 13 },
  // seed (4944116822809979520) omitted: beyond 2^53, and not part of the evidence.
  top_p: 1.0,
  temperature: 1.0,
  presence_penalty: 0.0,
  frequency_penalty: 0.0,
  system_fingerprint: 'fp_50cad350e4',
  input_user: null,
  service_tier: 'default',
  tools: null,
  metadata: {},
  choices: [
    {
      index: 0,
      message: {
        content: "Mind of circuits hum,\nLearning patterns in silence—\nFuture's quiet spark.",
        role: 'assistant',
        tool_calls: null,
        function_call: null,
      },
      finish_reason: 'stop',
      logprobs: null,
    },
  ],
  response_format: null,
};

const fetchReturning =
  (status: number, body: unknown, seen?: { url?: string; auth?: string | null }) =>
  async (input: string | URL | Request, init?: RequestInit) => {
    if (seen) {
      seen.url = String(input);
      seen.auth = new Headers(init?.headers).get('authorization');
    }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  };

describe('provider usage records (ADR-0083)', () => {
  it('accepts the retained receipt for its own id', () => {
    expect(parseUsageRecord(RECEIPT, 'chatcmpl-abc123')).toEqual({
      kind: 'found',
      record: {
        id: 'chatcmpl-abc123',
        model: 'gpt-4o-2024-08-06',
        created: 1738960610,
        promptTokens: 13,
        completionTokens: 18,
      },
    });
  });

  it('preserves UTF-16 identifiers and validates the stored model length in code units', () => {
    const id = 'call-\ud800';
    const model = '😀'.repeat(100);
    const body = { ...RECEIPT, id, model, created: Infinity };
    expect(parseUsageRecord(body, id)).toEqual({
      kind: 'found',
      record: { id, model, created: null, promptTokens: 13, completionTokens: 18 },
    });
    expect(parseUsageRecord({ ...body, model: model + 'x' }, id)).toEqual({
      kind: 'unusable',
      reason: 'the provider record names no model',
    });
  });

  it('refuses a record of another id, without usage, or that is not a completion', () => {
    expect(parseUsageRecord(RECEIPT, 'chatcmpl-other').kind).toBe('unusable');
    expect(parseUsageRecord({ ...RECEIPT, usage: null }, 'chatcmpl-abc123')).toEqual({
      kind: 'unusable',
      reason: 'the provider record has no token usage',
    });
    expect(
      parseUsageRecord({ ...RECEIPT, usage: { total_tokens: 31 } }, 'chatcmpl-abc123').kind,
    ).toBe('unusable');
    // A monthly or organization total is not a per-answer record.
    expect(
      parseUsageRecord(
        { object: 'organization.usage.completions.result', input_tokens: 9_000 },
        'chatcmpl-abc123',
      ).kind,
    ).toBe('unusable');
    expect(parseUsageRecord([RECEIPT], 'chatcmpl-abc123').kind).toBe('unusable');
  });

  it('matches a route model to the dated snapshot the provider resolved it to', () => {
    expect(sameModel('gpt-4o', 'gpt-4o-2024-08-06')).toBe(true);
    expect(sameModel('gpt-4o', 'gpt-4o')).toBe(true);
    expect(sameModel('gpt-4o', 'gpt-4o-mini-2024-07-18')).toBe(false);
    expect(sameModel('gpt-4', 'gpt-4-0613')).toBe(true);
    expect(sameModel('gpt-4o-mini', 'gpt-4o-2024-08-06')).toBe(false);
    expect(sameModel('m', 'other')).toBe(false);
  });

  it('reads the stored completion with the bearer key; 404 is no record', async () => {
    const seen: { url?: string; auth?: string | null } = {};
    const found = await retrieveChatCompletionUsage({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'sk-test',
      id: 'chatcmpl-abc123',
      timeoutMs: 1000,
      fetchImpl: fetchReturning(200, RECEIPT, seen) as typeof fetch,
    });
    expect(found.kind).toBe('found');
    expect(seen).toEqual({
      url: 'https://api.example.test/v1/chat/completions/chatcmpl-abc123',
      auth: 'Bearer sk-test',
    });
    const missing = await retrieveChatCompletionUsage({
      baseUrl: 'https://api.example.test/v1/',
      id: 'chatcmpl-abc123',
      timeoutMs: 1000,
      fetchImpl: fetchReturning(404, { error: { message: 'not found' } }) as typeof fetch,
    });
    expect(missing).toEqual({ kind: 'not_found' });
    await expect(
      retrieveChatCompletionUsage({
        baseUrl: 'https://api.example.test/v1',
        id: 'chatcmpl-abc123',
        timeoutMs: 1000,
        fetchImpl: fetchReturning(302, '') as typeof fetch,
      }),
    ).rejects.toBeInstanceOf(ModelError);
    expect(
      (
        await retrieveChatCompletionUsage({
          baseUrl: 'https://api.example.test/v1',
          id: '../admin',
          timeoutMs: 1000,
          fetchImpl: fetchReturning(200, RECEIPT) as typeof fetch,
        })
      ).kind,
    ).toBe('unusable');
  });

  it('the adapter captures the response id, also when a priced answer has no usage', async () => {
    const adapter = (body: unknown) =>
      new OpenAICompatibleAdapter(
        'm',
        'https://api.example.test/v1',
        { promptPer1kMicros: 0, completionPer1kMicros: 1000 },
        undefined,
        fetchReturning(200, body) as typeof fetch,
      );
    const ok = await adapter({
      id: 'chatcmpl-1',
      choices: [{ message: { content: 'Hi' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }).chat({ messages: [{ role: 'user', content: 'x' }], tools: [], timeoutMs: 1000 });
    expect(ok.providerResponseId).toBe('chatcmpl-1');
    const noUsage = await adapter({ id: 'chatcmpl-2', choices: [{ message: { content: 'Hi' } }] })
      .chat({ messages: [{ role: 'user', content: 'x' }], tools: [], timeoutMs: 1000 })
      .catch((e: unknown) => e);
    expect(noUsage).toBeInstanceOf(ModelError);
    expect((noUsage as ModelError).providerResponseId).toBe('chatcmpl-2');
    expect((noUsage as ModelError).delivery).toBe('unknown');
    const odd = await adapter({
      id: '<script>',
      choices: [{ message: { content: 'Hi' } }],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }).chat({ messages: [{ role: 'user', content: 'x' }], tools: [], timeoutMs: 1000 });
    expect(odd.providerResponseId).toBeUndefined();
  });

  // Guarded live check of the evidence format against OpenAI itself. Runs only with
  // AICOS_LIVE_OPENAI_KEY set (never in CI); it stores one tiny completion and reads it back.
  it.skipIf(!process.env.AICOS_LIVE_OPENAI_KEY)(
    'live: a stored completion reads back as its own usage record',
    async () => {
      const key = process.env.AICOS_LIVE_OPENAI_KEY!;
      const base = 'https://api.openai.com/v1';
      const created = (await (
        await fetch(`${base}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            store: true,
            max_tokens: 5,
            messages: [{ role: 'user', content: 'Say ok.' }],
          }),
        })
      ).json()) as { id: string; usage: { prompt_tokens: number; completion_tokens: number } };
      let found = null;
      for (let i = 0; i < 20 && !found; i += 1) {
        const r = await retrieveChatCompletionUsage({
          baseUrl: base,
          apiKey: key,
          id: created.id,
          timeoutMs: 10_000,
        });
        if (r.kind === 'found') found = r.record;
        else await new Promise((res) => setTimeout(res, 1500));
      }
      expect(found).toMatchObject({
        id: created.id,
        promptTokens: created.usage.prompt_tokens,
        completionTokens: created.usage.completion_tokens,
      });
      expect(sameModel('gpt-4o-mini', found!.model)).toBe(true);
    },
    60_000,
  );
});
