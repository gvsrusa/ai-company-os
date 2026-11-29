import { describe, expect, it } from 'vitest';
import {
  completionReason,
  incompleteAnswer,
  OllamaAdapter,
  OpenAICompatibleAdapter,
  type ModelRequest,
} from './index.js';

/** ADR-0097: the provider's completion reason survives the adapters and decides completeness. */
const req: ModelRequest = {
  messages: [{ role: 'user', content: 'hi' }],
  tools: [],
  timeoutMs: 5000,
};
const reply = (body: unknown) =>
  (async () =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
const free = { promptPer1kMicros: 0, completionPer1kMicros: 0 };

describe('completionReason', () => {
  it('keeps a well-formed reason, lower-cased, and drops anything else', () => {
    expect(completionReason('length')).toBe('length');
    expect(completionReason(' Tool_Calls ')).toBe('tool_calls');
    for (const v of [undefined, null, '', 'x'.repeat(41), 'stop now', '<b>', 7])
      expect(completionReason(v)).toBeUndefined();
  });
});

describe('adapters keep the completion reason', () => {
  it('OpenAI-compatible: choices[0].finish_reason', async () => {
    const a = new OpenAICompatibleAdapter(
      'm',
      'http://127.0.0.1:1/v1',
      free,
      undefined,
      reply({
        id: 'chatcmpl-1',
        choices: [{ finish_reason: 'length', message: { content: 'Half an ans' } }],
        usage: { prompt_tokens: 5, completion_tokens: 9 },
      }),
    );
    const r = await a.chat(req);
    expect(r).toMatchObject({
      content: 'Half an ans',
      finishReason: 'length',
      completionTokens: 9,
    });
  });
  it('OpenAI-compatible: no reason is recorded as none', async () => {
    const a = new OpenAICompatibleAdapter(
      'm',
      'http://127.0.0.1:1/v1',
      free,
      undefined,
      reply({ choices: [{ message: { content: 'ok' } }] }),
    );
    expect((await a.chat(req)).finishReason).toBeUndefined();
  });
  it('Ollama: done_reason', async () => {
    const a = new OllamaAdapter(
      'qwen3:4b',
      'http://127.0.0.1:1',
      reply({
        message: { content: '<think>only thinking</think>' },
        done_reason: 'stop',
        prompt_eval_count: 3,
        eval_count: 4,
      }),
    );
    const r = await a.chat(req);
    expect(r).toMatchObject({ content: '', finishReason: 'stop', promptTokens: 3 });
  });
});

describe('incompleteAnswer', () => {
  const tool = { id: 'c1', name: 'workspace_write', arguments: {} };
  it('a reply cut off at the output limit is truncated, text or tool call', () => {
    expect(
      incompleteAnswer({ content: 'Half', toolCalls: [], finishReason: 'length' }),
    ).toMatchObject({ kind: 'truncated', finishReason: 'length' });
    const partial = incompleteAnswer({
      content: '',
      toolCalls: [{ ...tool, invalid: 'the tool-call arguments are not valid JSON' }],
      finishReason: 'length',
    });
    expect(partial).toMatchObject({ kind: 'truncated' });
    expect(partial?.reason).toMatch(/^incomplete_model_answer: .*none of its tool calls ran/);
  });
  it('neither text nor a tool call is empty (a reasoning-only reply, after stripping)', () => {
    expect(
      incompleteAnswer({ content: '  \n', toolCalls: [], finishReason: 'stop' }),
    ).toMatchObject({ kind: 'empty', finishReason: 'stop' });
    expect(incompleteAnswer({ content: '', toolCalls: [] })).toMatchObject({
      kind: 'empty',
      finishReason: null,
    });
  });
  it('a tool-only reply and a final explanation are complete', () => {
    expect(incompleteAnswer({ content: '', toolCalls: [tool], finishReason: 'tool_calls' })).toBe(
      null,
    );
    expect(
      incompleteAnswer({
        content: 'Nothing needed changing.',
        toolCalls: [],
        finishReason: 'stop',
      }),
    ).toBe(null);
    expect(incompleteAnswer({ content: 'Done.', toolCalls: [] })).toBe(null);
  });
});
