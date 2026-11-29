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

  it('names the waiting operation; a publication never mentions an output allowance (ADR-0132)', () => {
    const pub = poolPickupFailure(
      {
        passed_over_version: 'aicos-private-worker/0.3.2',
        operation: 'publish',
        needs: ['publish_files'],
      },
      120,
    );
    expect(pub.message).toContain('took the publication');
    expect(pub.message).toContain('clean copy of the recorded changes');
    expect(pub.message).toContain('nothing was tested or published');
    expect(pub.message).not.toMatch(/output allowance|model call/);
    const read = poolPickupFailure(
      {
        passed_over_version: 'aicos-private-worker/0.4.0',
        operation: 'workspace_read',
        needs: ['workspace_state', 'workspace_recovery'],
      },
      90,
    );
    expect(read.message).toContain(
      'no private worker of the pool at aicos-private-worker/0.5.0 or later took the workspace read within 90 seconds',
    );
    expect(read.message).toContain('rebuild a lost working copy');
    const tests = poolPickupFailure(
      { passed_over_version: 'x/0.3.0', operation: 'run_tests', needs: ['workspace_state'] },
      120,
    );
    expect(tests.message).toContain(`at ${PRIVATE_WORKER_REQUIRED} or later took the test run`);
    expect(tests.message).toContain('no test ran');
  });

  it('is an offline pool when no worker passed it over', () => {
    const f = poolPickupFailure({ passed_over_version: null }, 120);
    expect(f.type).toBe('PoolOffline');
    expect(f.nonRetryable).toBe(true);
  });
});
