import { describe, expect, it } from 'vitest';
import { AgentRunHistory, ListQuery } from './index.js';

const id = () => crypto.randomUUID();
const totals = {
  runs: 2,
  succeeded: 1,
  failed: 1,
  cancelled: 0,
  live: 0,
  ended: 2,
  averageSeconds: 4,
  promptTokens: 300,
  completionTokens: 45,
  costMicros: 0,
  projects: 2,
};
const item = {
  id: id(),
  projectId: id(),
  projectName: 'Commerce',
  taskId: id(),
  taskTitle: 'Schema',
  state: 'succeeded',
  outcome: 'completed_unverified',
  usage: { steps: 1, toolCalls: 0, promptTokens: 300, completionTokens: 45, costMicros: 0 },
  failureReason: null,
  createdAt: '2026-12-05T10:00:00.000Z',
  endedAt: '2026-12-05T10:00:04.000Z',
};

describe('AgentRunHistory (ADR-0216)', () => {
  it('accepts a page with totals', () => {
    const page = { agentId: id(), items: [item], nextCursor: null, totals };
    expect(AgentRunHistory.parse(page)).toEqual(page);
  });
  it('is strict: no unknown fields on the page, the items or the totals', () => {
    const page = { agentId: id(), items: [item], nextCursor: null, totals };
    expect(AgentRunHistory.safeParse({ ...page, tenantId: id() }).success).toBe(false);
    expect(
      AgentRunHistory.safeParse({ ...page, items: [{ ...item, agentId: id() }] }).success,
    ).toBe(false);
    expect(AgentRunHistory.safeParse({ ...page, totals: { ...totals, x: 1 } }).success).toBe(false);
  });
  it('allows no average when no run ended, and refuses negative counts or unknown states', () => {
    const page = { agentId: id(), items: [], nextCursor: null, totals };
    expect(
      AgentRunHistory.safeParse({ ...page, totals: { ...totals, averageSeconds: null } }).success,
    ).toBe(true);
    expect(AgentRunHistory.safeParse({ ...page, totals: { ...totals, runs: -1 } }).success).toBe(
      false,
    );
    expect(
      AgentRunHistory.safeParse({ ...page, items: [{ ...item, state: 'done' }] }).success,
    ).toBe(false);
  });
  it('pages with the shared list query (limit 1-100, opaque cursor, nothing else)', () => {
    expect(ListQuery.parse({})).toEqual({ limit: 25 });
    expect(ListQuery.safeParse({ limit: '101' }).success).toBe(false);
    expect(ListQuery.safeParse({ project: id() }).success).toBe(false);
  });
});
