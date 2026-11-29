import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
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
/** Largest entry read back (an entry is well under 4 KB). */
const ENTRY_MAX_BYTES = 16 * 1024;
const NAME = /^stop-[0-9a-f]{40}\.json$/;
const TEMP = /^\.stop-[0-9a-f]{40}\.[0-9a-f-]{36}\.tmp$/;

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

const Entry = z
  .object({
    v: z.literal(1),
    platform: z.string().min(1).max(300),
    poolId: z.uuid(),
    jobId: z.uuid(),
    attempt: z.number().int().min(1).max(3),
    createdAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
    body: StoredStopReportBody,
  })
  .strict();
export type StoredStopReport = z.infer<typeof Entry>;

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

/** An entry's file key: its whole scope, so no two workers or attempts share a file. */
const keyOf = (platform: string, poolId: string, jobId: string, attempt: number) =>
  createHash('sha1').update(`${platform}\n${poolId}\n${jobId}\n${attempt}`).digest('hex');

export function createStopReportStore(opts: StopReportStoreOptions): StopReportStore {
  const now = opts.now ?? Date.now;
  const platform = new URL(opts.platform).origin;
  const max = opts.maxEntries ?? POOL_STOP_REPORT_STORE_MAX;
  const key = (jobId: string, attempt: number) => keyOf(platform, opts.poolId, jobId, attempt);
  const file = (k: string) => path.join(opts.dir, `stop-${k}.json`);
  let ready: Promise<void> | null = null;

  /** The directory, created private; a looser existing directory is tightened. */
  const prepare = () =>
    (ready ??= (async () => {
      await mkdir(opts.dir, { recursive: true, mode: 0o700 });
      const st = await stat(opts.dir);
      if (!st.isDirectory()) throw new Error('the stop report directory is not a directory');
      if ((st.mode & 0o077) !== 0) await chmod(opts.dir, 0o700);
    })().catch((e: unknown) => {
      ready = null;
      throw e;
    }));

  /** Reads every entry file; corrupt ones (and stale temporary files) are removed. */
  async function scan(): Promise<{ name: string; entry: StoredStopReport }[]> {
    await prepare();
    const out: { name: string; entry: StoredStopReport }[] = [];
    for (const name of await readdir(opts.dir)) {
      const full = path.join(opts.dir, name);
      if (TEMP.test(name)) {
        // A write interrupted by a crash; left a minute in case another worker is writing it.
        const st = await stat(full).catch(() => null);
        if (st && now() - st.mtimeMs > 60_000) await rm(full, { force: true });
        continue;
      }
      if (!NAME.test(name)) continue;
      let entry: StoredStopReport | null = null;
      try {
        const st = await stat(full);
        if (st.isFile() && st.size <= ENTRY_MAX_BYTES) {
          const parsed = Entry.safeParse(JSON.parse(await readFile(full, 'utf8')));
          // The name binds the entry to its scope: an edited or moved file is corrupt.
          const e = parsed.success ? parsed.data : null;
          if (e && name === `stop-${keyOf(e.platform, e.poolId, e.jobId, e.attempt)}.json`)
            entry = e;
        }
      } catch {
        entry = null;
      }
      if (!entry) {
        opts.log.warn({ file: name }, 'stop report entry is corrupt; removed');
        await rm(full, { force: true });
        continue;
      }
      out.push({ name, entry });
    }
    return out;
  }

  return {
    async save({ jobId, attempt, body, ttlMs }) {
      try {
        await prepare();
        const mine = (await scan()).filter(
          (e) => e.entry.platform === platform && e.entry.poolId === opts.poolId,
        );
        if (mine.length >= max) {
          opts.log.warn(
            { jobId, attempt },
            'stop report store is full; the report is kept in memory only',
          );
          return null;
        }
        const at = now();
        const entry: StoredStopReport = Entry.parse({
          v: 1,
          platform,
          poolId: opts.poolId,
          jobId,
          attempt,
          createdAt: new Date(at).toISOString(),
          expiresAt: new Date(at + ttlMs).toISOString(),
          body: StoredStopReportBody.parse(body),
        });
        const k = key(jobId, attempt);
        const temp = path.join(opts.dir, `.stop-${k}.${randomUUID()}.tmp`);
        const fh = await open(temp, 'wx', 0o600);
        try {
          await fh.writeFile(JSON.stringify(entry), 'utf8');
          await fh.sync();
        } finally {
          await fh.close();
        }
        await rename(temp, file(k));
        // Best effort: the rename itself survives a power loss once the directory is flushed.
        const d = await open(opts.dir, 'r').catch(() => null);
        await d?.sync().catch(() => undefined);
        await d?.close();
        return entry;
      } catch (e) {
        opts.log.warn(
          { jobId, attempt, err: (e as Error).message },
          'stop report could not be persisted; it is kept in memory only',
        );
        return null;
      }
    },
    async remove(jobId, attempt) {
      await rm(file(key(jobId, attempt)), { force: true }).catch((e: unknown) =>
        opts.log.warn(
          { jobId, attempt, err: (e as Error).message },
          'stop report entry not removed',
        ),
      );
    },
    async pending() {
      const out: StoredStopReport[] = [];
      for (const { name, entry } of await scan()) {
        if (Date.parse(entry.expiresAt) <= now()) {
          opts.log.warn(
            { jobId: entry.jobId, attempt: entry.attempt },
            'stop report expired before delivery; removed',
          );
          await rm(path.join(opts.dir, name), { force: true });
          continue;
        }
        if (entry.platform !== platform || entry.poolId !== opts.poolId) continue;
        out.push(entry);
      }
      return out.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    },
  };
}
