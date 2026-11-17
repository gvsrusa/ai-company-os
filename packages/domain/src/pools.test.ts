import { describe, expect, it } from 'vitest';
import {
  POOL_TASK_QUEUE_PATTERN,
  POOL_TOKEN_PATTERN,
  poolOnline,
  workerPoolsEnabled,
} from './pools.js';

describe('worker pools (RUN-012)', () => {
  it('is online only when seen within the last 120 seconds', () => {
    const now = new Date('2026-11-17T10:00:00Z');
    expect(poolOnline(null, now)).toBe(false);
    expect(poolOnline(new Date('2026-11-17T09:58:00.001Z'), now)).toBe(true);
    expect(poolOnline(new Date('2026-11-17T09:58:00Z'), now)).toBe(false);
  });
  it('WORKER_POOLS_ENABLED defaults on only for NODE_ENV development or test', () => {
    expect(workerPoolsEnabled({})).toBe(false);
    expect(workerPoolsEnabled({ NODE_ENV: '' })).toBe(false);
    expect(workerPoolsEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(workerPoolsEnabled({ NODE_ENV: 'staging' })).toBe(false);
    expect(workerPoolsEnabled({ NODE_ENV: 'development' })).toBe(true);
    expect(workerPoolsEnabled({ NODE_ENV: 'test' })).toBe(true);
    expect(workerPoolsEnabled({ NODE_ENV: 'production', WORKER_POOLS_ENABLED: 'true' })).toBe(true);
    expect(workerPoolsEnabled({ WORKER_POOLS_ENABLED: 'false' })).toBe(false);
    expect(() => workerPoolsEnabled({ WORKER_POOLS_ENABLED: 'yes' })).toThrow();
  });
  it('recognises generated tokens and queues only', () => {
    expect(POOL_TOKEN_PATTERN.test(`aicos_pool_${'A'.repeat(43)}`)).toBe(true);
    expect(POOL_TOKEN_PATTERN.test(`aicos_pool_${'A'.repeat(42)}`)).toBe(false);
    expect(POOL_TASK_QUEUE_PATTERN.test('pool-0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
    expect(POOL_TASK_QUEUE_PATTERN.test('agent-runs')).toBe(false);
  });
});
