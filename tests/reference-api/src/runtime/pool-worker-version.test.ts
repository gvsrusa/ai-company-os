import { describe, expect, it } from 'vitest';
import { poolWorkerVersionStatus, PRIVATE_WORKER_REQUIRED } from '@aicos/domain';
import {
  poolVersionReason,
  poolVersionStatusOf,
  type OnlineVersion,
} from './pool-worker-version.js';

const OLD = 'aicos-private-worker/0.1.0';
const seen = (...vs: string[]): OnlineVersion[] =>
  vs.map((version) => ({
    version,
    versionStatus: poolWorkerVersionStatus(version),
    lastSeenAt: new Date(),
  }));
const pool = (versionStatus: ReturnType<typeof poolVersionStatusOf>, online = true) => ({
  name: 'Box',
  status: 'active' as const,
  online,
  lastVersion: OLD,
  versionStatus,
});

describe('pool versions over the online window (ADR-0129)', () => {
  it('no single heartbeat speaks for the pool', () => {
    expect(poolVersionStatusOf(OLD, [])).toBe('outdated');
    expect(poolVersionStatusOf(OLD, seen(OLD, PRIVATE_WORKER_REQUIRED))).toBe('compatible');
    expect(poolVersionStatusOf(PRIVATE_WORKER_REQUIRED, seen(OLD))).toBe('outdated');
    expect(poolVersionStatusOf(OLD, seen(OLD, 'acme-fork/7'))).toBe('unknown');
  });

  it('mixed is named without blocking; all old blocks; offline defers to the offline reason', () => {
    const mixed = seen(OLD, PRIVATE_WORKER_REQUIRED);
    const r = poolVersionReason(pool(poolVersionStatusOf(OLD, mixed)), mixed);
    expect(r).toMatchObject({ code: 'pool_worker_versions_mixed', blocking: false });
    expect(r?.message).toContain(OLD);
    expect(poolVersionReason(pool('outdated'), seen(OLD))).toMatchObject({
      code: 'pool_worker_outdated',
      blocking: true,
    });
    expect(poolVersionReason(pool('compatible'), seen(PRIVATE_WORKER_REQUIRED))).toBeNull();
    expect(poolVersionReason(pool('outdated', false), seen(OLD))).toBeNull();
  });
});
