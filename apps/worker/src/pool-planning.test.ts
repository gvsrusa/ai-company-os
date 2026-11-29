import { describe, expect, it } from 'vitest';
import { pino } from 'pino';
import { ModelError, type ModelAdapter, type ModelRequest } from '@aicos/agent-runtime';
import { createPoolActivities, poolJobHandler, PoolJobError } from './pool.js';
import { PoolPlanInput } from './pool-planning.js';

/** ADR-0143: the pool side of a planning call. */
const TENANT = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
const input = (over: Record<string, unknown> = {}) => ({
  tenantId: TENANT,
  planningRunId: '6798740c-7935-4b98-9c8e-d145f31fb31e',
  draftId: 'ad44e648-19bf-4822-83b2-1f88e0a228fb',
  route: 'test:scripted',
  endpoint: null,
  messages: [
    { role: 'system', content: 'You have no tools.' },
    { role: 'user', content: '{"objective":{"title":"x"}}' },
  ],
  maxOutputTokens: 900,
  timeoutMs: 30_000,
  ...over,
});

function pool(chat: (req: ModelRequest) => Promise<unknown>, maxOutputTokens?: number) {
  const seen: ModelRequest[] = [];
  const adapter = {
    id: 'pool@1',
    provider: 'test',
    model: 'scripted',
    pricing: { promptPer1kMicros: 0, completionPer1kMicros: 0 },
    chat: (req: ModelRequest) => {
      seen.push(req);
      return chat(req);
    },
  } as unknown as ModelAdapter;
  const activities = createPoolActivities({
    tenantId: TENANT,
    modelFor: () => adapter,
    log: pino({ level: 'silent' }),
    ...(maxOutputTokens ? { maxOutputTokens } : {}),
  });
  return { activities, seen };
}
const ok = async () => ({
  content: '{"tasks":[]}',
  toolCalls: [],
  promptTokens: 5,
  completionTokens: 7,
  durationMs: 1.4,
  finishReason: 'stop',
});

describe('poolPlanCall (ADR-0143)', () => {
  it('sends the two messages with no tools and the smaller output allowance', async () => {
    const { activities, seen } = pool(ok, 500);
    const out = await poolJobHandler(activities, 'plan_step')(
      input(),
      new AbortController().signal,
    );
    expect(out).toMatchObject({
      ok: true,
      response: { content: '{"tasks":[]}', promptTokens: 5, completionTokens: 7, durationMs: 1 },
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.tools).toEqual([]);
    expect(seen[0]!.maxOutputTokens).toBe(500);
    expect(seen[0]!.timeoutMs).toBe(30_000);
    expect(seen[0]!.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('refuses a tool list, extra messages or a missing allowance before any call', async () => {
    const { activities, seen } = pool(ok);
    const signal = new AbortController().signal;
    for (const bad of [
      input({ tools: [{ name: 'x', description: '', parameters: {} }] }),
      input({ messages: [...input().messages, { role: 'user', content: 'more' }] }),
      input({ messages: [{ role: 'assistant', content: 'x' }, input().messages[1]] }),
      input({ maxOutputTokens: undefined }),
    ])
      await expect(activities.poolPlanCall(bad, signal)).rejects.toMatchObject({
        type: 'PoolInputInvalid',
      });
    expect(seen).toHaveLength(0);
    expect(PoolPlanInput.safeParse(input()).success).toBe(true);
  });

  it('refuses another organization and reports provider failures as data', async () => {
    const { activities } = pool(() => Promise.reject(new ModelError('upstream 503', true)));
    const signal = new AbortController().signal;
    await expect(
      activities.poolPlanCall(input({ tenantId: '3fe53c59-8d75-44af-802d-664608943b0b' }), signal),
    ).rejects.toBeInstanceOf(PoolJobError);
    expect(await activities.poolPlanCall(input(), signal)).toMatchObject({
      ok: false,
      transient: true,
      error: 'upstream 503',
    });
  });
});
