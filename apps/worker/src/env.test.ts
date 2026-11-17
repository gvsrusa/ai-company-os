import { describe, expect, it } from 'vitest';
import { loadWorkerEnv } from './env.js';

const base = {
  WORKER_DATABASE_URL: 'postgres://aicos_worker:pw@127.0.0.1:5432/aicos',
  WORKER_ENVELOPE_KEY: 'w'.repeat(32),
  RELAY_DATABASE_URL: 'postgres://app_runtime:pw@127.0.0.1:5432/aicos',
};

type Flag =
  'ALLOW_LOOPBACK_MODEL_ENDPOINTS' | 'WORKER_POOLS_ENABLED' | 'ALLOW_LOOPBACK_INTEGRATION_TARGETS';
const FLAGS: Flag[] = [
  'ALLOW_LOOPBACK_MODEL_ENDPOINTS',
  'WORKER_POOLS_ENABLED',
  'ALLOW_LOOPBACK_INTEGRATION_TARGETS',
];

describe('worker deployment flags (ADR-0034/0035/0036)', () => {
  it.each(FLAGS)('%s treats an unset NODE_ENV as production', (flag) => {
    expect(loadWorkerEnv({ ...base })[flag]).toBe(false);
    expect(loadWorkerEnv({ ...base, NODE_ENV: '' })[flag]).toBe(false);
    expect(loadWorkerEnv({ ...base, NODE_ENV: 'production' })[flag]).toBe(false);
    expect(loadWorkerEnv({ ...base, NODE_ENV: 'development' })[flag]).toBe(true);
    expect(loadWorkerEnv({ ...base, NODE_ENV: 'test' })[flag]).toBe(true);
  });
  it.each(FLAGS)('%s: an explicit value wins and anything else is rejected', (flag) => {
    expect(loadWorkerEnv({ ...base, [flag]: 'true' })[flag]).toBe(true);
    expect(loadWorkerEnv({ ...base, NODE_ENV: 'test', [flag]: 'false' })[flag]).toBe(false);
    expect(() => loadWorkerEnv({ ...base, [flag]: '1' })).toThrow(flag);
  });
});
