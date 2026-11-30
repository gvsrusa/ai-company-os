import { describe, expect, it } from 'vitest';
import {
  POOL_TASK_QUEUE_PATTERN,
  POOL_TOKEN_PATTERN,
  poolJobRelease,
  poolOnline,
  poolWorkerHas,
  poolWorkerLacks,
  poolWorkerVersionStatus,
  PRIVATE_WORKER_REQUIRED,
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

  it('orders reported private worker versions numerically against the required release (ADR-0123)', () => {
    expect(PRIVATE_WORKER_REQUIRED).toBe('aicos-private-worker/0.4.0');
    const v = (x: string | null) => poolWorkerVersionStatus(x);
    expect(v('aicos-private-worker/0.4.0')).toBe('compatible');
    expect(v('aicos-private-worker/0.4.1')).toBe('compatible');
    expect(v('aicos-private-worker/0.10.0')).toBe('compatible');
    expect(v('aicos-private-worker/1.0.0')).toBe('compatible');
    expect(v('aicos-private-worker/0.4.0+build.7')).toBe('compatible');
    // ADR-0127: 0.3.x cannot verify its working copy or publish from a clean copy.
    expect(v('aicos-private-worker/0.3.0')).toBe('outdated');
    expect(v('aicos-private-worker/0.3.9')).toBe('outdated');
    expect(v('aicos-private-worker/0.2.9')).toBe('outdated');
    expect(v('aicos-private-worker/0.2.10')).toBe('outdated');
    expect(v('aicos-private-worker/0.1.0')).toBe('outdated');
    expect(v('aicos-private-worker/0.2.0-rc.1')).toBe('outdated');
    // A pre-release of the required version, an unrecognized build and no report: unknown.
    expect(v('aicos-private-worker/0.4.0-rc.1')).toBe('unknown');
    expect(v('aicos-private-worker/0.4')).toBe('unknown');
    expect(v('aicos-private-worker/00.4.0')).toBe('unknown');
    expect(v('test-pool/1')).toBe('unknown');
    expect(v('my-fork/9.9.9')).toBe('unknown');
    expect(v(null)).toBe('unknown');
  });

  it('ADR-0132: a worker lacks exactly the features released after its version', () => {
    const lacks = (x: string | null) => poolWorkerLacks(x);
    expect(lacks('aicos-private-worker/0.2.9')).toEqual([
      'output_allowance',
      'workspace_state',
      'publish_files',
      'workspace_recovery',
      'read_window',
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/0.3.4')).toEqual([
      'workspace_state',
      'publish_files',
      'workspace_recovery',
      'read_window',
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/0.4.0')).toEqual([
      'workspace_recovery',
      'read_window',
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/0.4.0-rc.1')).toEqual([
      'workspace_recovery',
      'read_window',
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/0.5.0')).toEqual([
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/0.5.0-rc.1')).toEqual([
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    // ADR-0147: the targeted edit needs 0.7.0.
    expect(lacks('aicos-private-worker/0.6.0')).toEqual([
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    // ADR-0151: the literal search and the page revision need 0.8.0.
    expect(lacks('aicos-private-worker/0.7.0')).toEqual([
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    // ADR-0156: listing a directory's immediate entries needs 0.9.0.
    expect(lacks('aicos-private-worker/0.8.0')).toEqual([
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(poolWorkerHas('aicos-private-worker/0.9.0-rc.1', 'workspace_children')).toBe(false);
    // ADR-0159: the guarded whole-file write and the compact rebuild need 1.0.0.
    expect(lacks('aicos-private-worker/0.9.0')).toEqual([
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/0.10.2+build.7')).toEqual([
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('aicos-private-worker/1.0.0-rc.1')).toEqual([
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(poolWorkerHas('aicos-private-worker/1.0.0-rc.1', 'compact_recovery')).toBe(false);
    expect(lacks('aicos-private-worker/1.0.0')).toEqual([
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    // ADR-0164: the revision-checked deletion needs 1.1.0.
    expect(lacks('aicos-private-worker/1.1.0')).toEqual([
      'publish_only_if_green',
      'require_change',
    ]);
    // ADR-0169: withholding a failing publication needs 1.2.0, a release the platform knows.
    expect(lacks('aicos-private-worker/1.2.0')).toEqual(['require_change']);
    expect(lacks('aicos-private-worker/1.2.0-rc.1')).toEqual([
      'publish_only_if_green',
      'require_change',
    ]);
    // ADR-0179: refusing an empty change needs 1.4.0, a release the platform knows.
    expect(lacks('aicos-private-worker/1.3.0')).toEqual(['require_change']);
    expect(lacks('aicos-private-worker/1.4.0')).toEqual([]);
    expect(lacks('aicos-private-worker/1.4.0-rc.1')).toEqual(['require_change']);
    expect(poolJobRelease(['require_change'])).toBe('aicos-private-worker/1.4.0');
    expect(poolWorkerHas('aicos-private-worker/1.4.0', 'require_change')).toBe(true);
    expect(poolJobRelease(['publish_only_if_green'])).toBe('aicos-private-worker/1.2.0');
    expect(poolWorkerHas('aicos-private-worker/1.2.0', 'publish_only_if_green')).toBe(true);
    expect(poolJobRelease(['workspace_delete'])).toBe('aicos-private-worker/1.1.0');
    expect(poolWorkerHas('aicos-private-worker/1.1.0-rc.1', 'workspace_delete')).toBe(false);
    expect(poolJobRelease(['write_precondition'])).toBe('aicos-private-worker/1.0.0');
    expect(poolWorkerHas('aicos-private-worker/1.0.0', 'compact_recovery')).toBe(true);
    // ADR-0143: only a recognized release with the feature plans; anything else may still work.
    expect(lacks('aicos-private-worker/0.6.0-rc.1')).toEqual([
      'plan_call',
      'workspace_edit',
      'read_revision',
      'workspace_search',
      'workspace_children',
      'write_precondition',
      'compact_recovery',
      'workspace_delete',
      'publish_only_if_green',
      'require_change',
    ]);
    expect(lacks('test-pool/1')).toEqual(['plan_call', 'publish_only_if_green', 'require_change']);
    expect(lacks(null)).toEqual(['plan_call', 'publish_only_if_green', 'require_change']);
    expect(poolJobRelease([])).toBe(PRIVATE_WORKER_REQUIRED);
    expect(poolJobRelease(['output_allowance'])).toBe(PRIVATE_WORKER_REQUIRED);
    expect(poolJobRelease(['workspace_state', 'workspace_recovery'])).toBe(
      'aicos-private-worker/0.5.0',
    );
    expect(poolJobRelease(['bogus'])).toBe(PRIVATE_WORKER_REQUIRED);
    expect(poolJobRelease(['plan_call'])).toBe('aicos-private-worker/0.6.0');
    expect(poolJobRelease(['workspace_edit', 'plan_call'])).toBe('aicos-private-worker/0.7.0');
    expect(poolWorkerHas('aicos-private-worker/0.7.0', 'workspace_edit')).toBe(true);
    expect(poolWorkerHas('aicos-private-worker/0.7.0-rc.1', 'workspace_edit')).toBe(false);
    expect(poolWorkerHas('aicos-private-worker/0.6.9', 'workspace_edit')).toBe(false);
    expect(poolWorkerHas('test-pool/1', 'workspace_edit')).toBe(false);
    expect(poolWorkerHas(null, 'workspace_edit')).toBe(false);
    expect(poolJobRelease(['workspace_search'])).toBe('aicos-private-worker/0.8.0');
    expect(poolWorkerHas('aicos-private-worker/0.8.0', 'workspace_search')).toBe(true);
    expect(poolWorkerHas('aicos-private-worker/0.7.9', 'read_revision')).toBe(false);
    expect(poolJobRelease(['workspace_children'])).toBe('aicos-private-worker/0.9.0');
    expect(poolWorkerHas('aicos-private-worker/0.9.0', 'workspace_children')).toBe(true);
    expect(poolWorkerHas('aicos-private-worker/0.8.9', 'workspace_children')).toBe(false);
  });
});
