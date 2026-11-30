import { describe, expect, it } from 'vitest';
import {
  completionReason,
  filteredAnswer,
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
  it('retains UTF-16 content, call IDs and embedded JSON arguments across the native boundary', async () => {
    const value = '\ud800';
    const message = {
      content: `<think>discard me</think> \uFEFF${value}`,
      tool_calls: [{ id: value, function: { name: 'inspect', arguments: `{"value":"${value}"}` } }],
    };
    const adapter = new OpenAICompatibleAdapter(
      'm',
      'http://localhost',
      free,
      undefined,
      reply({ choices: [{ message }] }),
    );
    const result = await adapter.chat(req);
    expect(result.content).toBe(value);
    expect(result.toolCalls).toEqual([{ id: value, name: 'inspect', arguments: { value } }]);
  });

  it('decodes nested tool arguments without a recursive Rust object conversion', async () => {
    const levels = 800;
    const args = '{"nested":' + '['.repeat(levels) + '7' + ']'.repeat(levels) + '}';
    const adapter = new OpenAICompatibleAdapter(
      'm',
      'http://localhost',
      free,
      undefined,
      reply({
        choices: [
          { message: { tool_calls: [{ function: { name: 'inspect', arguments: args } }] } },
        ],
      }),
    );
    let leaf = (await adapter.chat(req)).toolCalls[0]?.arguments.nested;
    for (let i = 0; i < levels; i++) leaf = (leaf as unknown[])[0];
    expect(leaf).toBe(7);
  });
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

describe('filteredAnswer (ADR-0113)', () => {
  const tool = { id: 'c1', name: 'workspace_write', arguments: { path: 'a', content: 'b' } };
  it('an explicit content_filter outcome fails whatever survived the filter', () => {
    const text = filteredAnswer({
      content: 'Here is the change',
      toolCalls: [],
      finishReason: 'content_filter',
    });
    expect(text).toMatchObject({ kind: 'filtered', finishReason: 'content_filter' });
    expect(text?.reason).toMatch(/^content_filtered: .*nothing was published$/);
    const withTool = filteredAnswer({
      content: '',
      toolCalls: [tool],
      finishReason: 'content_filter',
    });
    expect(withTool?.reason).toMatch(/none of its tool calls ran/);
    expect(
      filteredAnswer({ content: '', toolCalls: [], finishReason: 'content_filter' }),
    ).toMatchObject({ kind: 'filtered' });
  });
  it('stop, tool_calls, length and an omitted reason are not filtered', () => {
    expect(filteredAnswer({ content: 'Done.', toolCalls: [], finishReason: 'stop' })).toBe(null);
    expect(filteredAnswer({ content: '', toolCalls: [tool], finishReason: 'tool_calls' })).toBe(
      null,
    );
    expect(filteredAnswer({ content: 'Half', toolCalls: [], finishReason: 'length' })).toBe(null);
    expect(filteredAnswer({ content: 'Done.', toolCalls: [] })).toBe(null);
  });
  it('the adapter preserves content_filter alongside a valid tool call', async () => {
    const a = new OpenAICompatibleAdapter(
      'm',
      'http://127.0.0.1:1/v1',
      { promptPer1kMicros: 0, completionPer1kMicros: 0 },
      undefined,
      (async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: 'content_filter',
                message: {
                  content: 'partial',
                  tool_calls: [{ id: 't', function: { name: 'task_details', arguments: '{}' } }],
                },
              },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch,
    );
    const r = await a.chat(req);
    expect(r.finishReason).toBe('content_filter');
    expect(r.toolCalls).toHaveLength(1);
    expect(filteredAnswer(r)?.kind).toBe('filtered');
  });
});
