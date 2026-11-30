import { stopReportOperation } from '@aicos/backend-native';
import type { Logger } from 'pino';
import { z } from 'zod';

/**
 * ADR-0167: a private worker's undelivered stop reports (ADR-0162), kept on its own disk so a
 * restart during a partition does not lose its only account of which provider writes it sent.
 *
 * - One file per attempt, written atomically (a private temporary file, flushed, then renamed)
 *   before the first delivery; the directory is 0700 and every file 0600.
 * - Only the existing report fields are stored (lease id, reason, last confirmed expiry, the
 *   provider writes and their acknowledgement, worker version), scoped to the platform, pool, job
 *   and attempt. Never the pool token, a job's input or any request or response body.
 * - Retention is bounded: an entry lives one hour from when the worker stopped (as the in-memory
 *   retry did), and a scope keeps at most POOL_STOP_REPORT_STORE_MAX entries.
 * - On startup, entries of this platform and pool are resumed; another pool's or platform's are
 *   left alone (a host may run several workers); expired and corrupt entries are removed.
 */

export const POOL_STOP_REPORT_STORE_MAX = 256;
export const StoredStopReportBody = z
  .object({
    leaseId: z.uuid(),
    reason: z.enum(['lease_expired', 'renewal_refused']),
    confirmedLeaseExpiresAt: z.iso.datetime({ offset: true }).nullable(),
    mutations: z
      .array(
        z
          .object({
            method: z.enum([
              'treeWithChanges',
              'commitToNewBranch',
              'openPullRequest',
              'mergePullRequest',
            ]),
            acknowledged: z.boolean(),
          })
          .strict(),
      )
      .max(20),
    version: z.string().min(1).max(100).optional(),
  })
  .strict();
export type StoredStopReportBody = z.infer<typeof StoredStopReportBody>;

export interface StoredStopReport {
  v: 1;
  platform: string;
  poolId: string;
  jobId: string;
  attempt: number;
  createdAt: string;
  expiresAt: string;
  body: StoredStopReportBody;
}

export interface StopReportStore {
  /** Persists a report before its first delivery; false when it could not be kept. */
  save(r: {
    jobId: string;
    attempt: number;
    body: StoredStopReportBody;
    ttlMs: number;
  }): Promise<StoredStopReport | null>;
  /** Drops an entry (delivered, refused or given up). */
  remove(jobId: string, attempt: number): Promise<void>;
  /** This scope's unexpired entries, oldest first (expired and corrupt entries are removed). */
  pending(): Promise<StoredStopReport[]>;
}

export interface StopReportStoreOptions {
  dir: string;
  /** The control plane's origin (scheme, host, port). */
  platform: string;
  poolId: string;
  log: Logger;
  /** Wall clock (retention survives restarts, so it is not the monotonic lease clock). */
  now?: () => number;
  maxEntries?: number;
}

interface StoreOutcome {
  entries: StoredStopReport[];
  warnings: (
    { kind: 'corrupt'; file: string } | { kind: 'expired'; jobId: string; attempt: number }
  )[];
  full: boolean;
}

export function createStopReportStore(opts: StopReportStoreOptions): StopReportStore {
  const now = opts.now ?? Date.now;
  const platform = new URL(opts.platform).origin;
  const execute = async (operation: object) => {
    const raw = await stopReportOperation(
      opts.dir,
      platform,
      opts.poolId,
      now(),
      JSON.stringify(operation),
    );
    const outcome = JSON.parse(raw) as StoreOutcome;
    for (const warning of outcome.warnings) {
      if (warning.kind === 'corrupt') {
        opts.log.warn({ file: warning.file }, 'stop report entry is corrupt; removed');
      } else {
        opts.log.warn(
          { jobId: warning.jobId, attempt: warning.attempt },
          'stop report expired before delivery; removed',
        );
      }
    }
    return outcome;
  };
  return {
    async save({ jobId, attempt, ttlMs, body }) {
      try {
        const out = await execute({
          op: 'save',
          jobId,
          attempt,
          ttlMs,
          body,
          maxEntries: opts.maxEntries ?? POOL_STOP_REPORT_STORE_MAX,
        });
        if (out.full)
          opts.log.warn(
            { jobId, attempt },
            'stop report store is full; the report is kept in memory only',
          );
        return out.entries[0] ?? null;
      } catch (e) {
        opts.log.warn(
          { jobId, attempt, err: (e as Error).message },
          'stop report could not be persisted; it is kept in memory only',
        );
        return null;
      }
    },
    async remove(jobId, attempt) {
      try {
        await execute({ op: 'remove', jobId, attempt });
      } catch (e) {
        opts.log.warn(
          { jobId, attempt, err: (e as Error).message },
          'stop report entry not removed',
        );
      }
    },
    async pending() {
      return (await execute({ op: 'pending' })).entries;
    },
  };
}
