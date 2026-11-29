import { describe, expect, it } from 'vitest';
import { PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import { poolPickupFailure } from './pool-wait.js';

describe('pool pickup timeout (ADR-0129)', () => {
  it('names the old version that passed the step over', () => {
    const f = poolPickupFailure({ passed_over_version: 'aicos-private-worker/0.2.0' }, 120);
    expect(f.type).toBe('PoolWorkerOutdated');
    expect(f.nonRetryable).toBe(true);
    expect(f.message).toContain('aicos-private-worker/0.2.0');
    expect(f.message).toContain(PRIVATE_WORKER_REQUIRED);
  });

  it('is an offline pool when no worker passed it over', () => {
    const f = poolPickupFailure({ passed_over_version: null }, 120);
    expect(f.type).toBe('PoolOffline');
    expect(f.nonRetryable).toBe(true);
  });
});
