import { describe, expect, it } from 'vitest';
import {
  ambiguousToolBatch,
  assignToolCallIds,
  OllamaAdapter,
  OpenAICompatibleAdapter,
  type ModelRequest,
} from './index.js';

/** ADR-0184: tool-call IDs are unique within one response; duplicates are reported, not fixed. */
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
const fn = (name: string) => ({ function: { name, arguments: '{}' } });

describe('assignToolCallIds', () => {
  it('keeps explicit IDs and generates call_<i> for missing ones', () => {
    expect(assignToolCallIds(['a', undefined, null, ''])).toEqual([
      'a',
      'call_1',
      'call_2',
      'call_3',
    ]);
  });
  it('never generates an ID an explicit call (earlier or later) already has', () => {
    expect(assignToolCallIds([undefined, 'call_0'])).toEqual(['call_0_1', 'call_0']);
    expect(assignToolCallIds(['call_1', undefined])).toEqual(['call_1', 'call_1_1']);
    expect(assignToolCallIds(['call_1', undefined, 'call_1_1'])).toEqual([
      'call_1',
      'call_1_2',
      'call_1_1',
    ]);
    const ids = assignToolCallIds([undefined, 'call_0_1', 'call_0', undefined]);
    expect(new Set(ids).size).toBe(4);
  });
  it('leaves explicit duplicates in place for the batch check', () => {
    expect(assignToolCallIds(['x', 'x', undefined])).toEqual(['x', 'x', 'call_2']);
  });
});

describe('ambiguousToolBatch', () => {
  it('is null for distinct IDs, identical tool names included', () => {
    expect(ambiguousToolBatch([])).toBeNull();
    expect(ambiguousToolBatch([{ id: 'a' }, { id: 'b' }, { id: 'c' }])).toBeNull();
  });
  it('reports every duplicate group by 1-based position, never the IDs', () => {
    const r = ambiguousToolBatch([
      { id: 'w1' },
      { id: 'k' },
      { id: 'w1' },
      { id: 'z' },
      { id: 'z' },
      { id: 'w1' },
    ]);
    expect(r).toEqual({
      calls: 6,
      positions: [
        [1, 3, 6],
        [4, 5],
      ],
      reason:
        "ambiguous_tool_batch: the model's answer gave more than one of its 6 tool calls the same call ID (calls 1, 3 and 6; calls 4 and 5), so their results could not be told apart; none of its tool calls ran and nothing was published",
    });
    expect(r?.reason).not.toContain('w1');
  });
  it('bounds what it records', () => {
    const r = ambiguousToolBatch(Array.from({ length: 100 }, () => ({ id: 'same' })));
    expect(r?.positions).toHaveLength(1);
    expect(r?.positions[0]).toHaveLength(32);
  });
});

describe('adapters', () => {
  it('OpenAI-compatible: a missing ID never takes an explicit one; explicit duplicates stay', async () => {
    const a = new OpenAICompatibleAdapter(
      'm',
      'http://127.0.0.1:1/v1',
      free,
      undefined,
      reply({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                { id: 'call_1', ...fn('task_details') },
                fn('task_details'),
                { id: 'dup', ...fn('workspace_read') },
                { id: 'dup', ...fn('workspace_read') },
              ],
            },
          },
        ],
      }),
    );
    const r = await a.chat(req);
    expect(r.toolCalls.map((c) => c.id)).toEqual(['call_1', 'call_1_1', 'dup', 'dup']);
    expect(ambiguousToolBatch(r.toolCalls)?.positions).toEqual([[3, 4]]);
  });
  it('Ollama: the same', async () => {
    const a = new OllamaAdapter(
      'qwen3:4b',
      'http://127.0.0.1:1',
      reply({
        message: {
          content: '',
          tool_calls: [
            { function: { name: 'task_details', arguments: {} } },
            { id: 'call_0', function: { name: 'task_details', arguments: {} } },
          ],
        },
        done_reason: 'stop',
      }),
    );
    const r = await a.chat(req);
    expect(r.toolCalls.map((c) => c.id)).toEqual(['call_0_1', 'call_0']);
    expect(ambiguousToolBatch(r.toolCalls)).toBeNull();
  });
});
