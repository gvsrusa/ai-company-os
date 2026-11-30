import { describe, expect, it } from 'vitest';
import { spendLedgerTaskQueue, taskQueueFor } from './execution-routes.js';

describe('spend-ledger task queue (ADR-0081)', () => {
  it('derives a distinct queue from the base one unless configured', () => {
    expect(spendLedgerTaskQueue('agent-runs')).toBe('agent-runs-ledger-v1');
    expect(spendLedgerTaskQueue('agent-runs', ' ledger ')).toBe('ledger');
    expect(spendLedgerTaskQueue('agent-runs', '')).toBe('agent-runs-ledger-v1');
    expect(() => spendLedgerTaskQueue('base', 'ledger', 'base')).toThrow(/native planning queue/);
    expect(() => spendLedgerTaskQueue('base', 'ledger', 'ledger')).toThrow(/native planning queue/);
    expect(spendLedgerTaskQueue('base', 'ledger', 'planning')).toBe('ledger');
    expect(() => spendLedgerTaskQueue('agent-runs', 'agent-runs')).toThrow(/must differ/);
  });
  it('routes by the persisted decision only', () => {
    const queues = { base: 'b', ledger: 'b-ledger-v1' };
    expect(taskQueueFor('ledger', queues)).toBe('b-ledger-v1');
    expect(taskQueueFor('legacy', queues)).toBe('b');
  });
});
