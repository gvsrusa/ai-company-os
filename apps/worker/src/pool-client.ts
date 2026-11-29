import { POOL_JOB_KINDS } from '@aicos/domain';
import type { Logger } from 'pino';
import { z } from 'zod';
import { LeaseDeadline, LeaseExpired, systemClock, type LeaseClock } from './lease-deadline.js';
import { mutationsSent } from './lease-mutations.js';
import { PoolJobError, poolJobHandler, type PoolActivities } from './pool.js';
import type { StopReportStore, StoredStopReportBody } from './stop-report-store.js';

/**
 * HTTPS job loop of a private worker (RUN-012, ADR-0046). The pool opens only outbound requests
 * to the control plane, authenticated by its pool token: it long-polls for a job of its own
 * pool, renews the lease while it works, and answers with the result or a failure. It never
 * talks to Temporal or a database.
 */

/** The lease answer (mirrors WorkerPoolJob in @aicos/contracts). */
const LeasedJob = z
  .object({
    jobId: z.uuid(),
    leaseId: z.uuid(),
    kind: z.enum(POOL_JOB_KINDS),
    input: z.record(z.string(), z.unknown()),
    attempt: z.number().int().min(1),
    leaseExpiresAt: z.string(),
  })
  .strict();
type LeasedJob = z.infer<typeof LeasedJob>;
/** A renewal answer (mirrors WorkerPoolJobRenewed); anything else leaves the deadline as it was. */
const Renewed = z.object({ leaseExpiresAt: z.iso.datetime({ offset: true }) }).strict();

export class PoolTokenRejected extends Error {}

export interface PoolClientOptions {
  apiUrl: string;
  token: string;
  version: string;
  activities: PoolActivities;
  log: Logger;
  /** Parallel lease loops (each works one job at a time). */
  concurrency?: number;
  /** Long-poll wait per lease request (seconds, at most 20). */
  waitSeconds?: number;
  /** Lease renewal interval while a job runs (the lease lasts 60 s). */
  renewEveryMs?: number;
  /** ADR-0155: the monotonic clock and timers of the lease deadline, renewals and the drain. */
  clock?: LeaseClock;
  /** ADR-0155: margin subtracted from every confirmed lease span (default 2 s). */
  leaseSafetyMs?: number;
  /** ADR-0162: first retry delay of an undelivered stop report (doubles up to the maximum). */
  stopReportRetryMs?: number;
  /** ADR-0162: longest retry delay of an undelivered stop report (default 60 s). */
  stopReportRetryMaxMs?: number;
  /**
   * ADR-0167: where undelivered stop reports are persisted before their first delivery and
   * resumed from when the worker starts again (scoped to this platform and pool). Without it a
   * report lives in memory only, as before.
   */
  stopReports?: StopReportStore;
}

/** ADR-0162: how long an undelivered stop report is retried before it is given up (1 hour). */
export const POOL_STOP_REPORT_TTL_MS = 60 * 60 * 1000;
/** Most provider writes a stop report names (the platform's limit). */
const STOP_MUTATIONS_MAX = 20;
const PROVIDER_MUTATIONS = new Set([
  'treeWithChanges',
  'commitToNewBranch',
  'openPullRequest',
  'mergePullRequest',
]);
type SentMutation = StoredStopReportBody['mutations'][number];
const isProviderMutation = (m: { method: string }): m is SentMutation =>
  PROVIDER_MUTATIONS.has(m.method);

const MAX_ERROR = 1000;
/**
 * Largest control-plane answer read (a lease carries at most 1 MB of job input, plus framing).
 * Anything larger is refused without buffering it: Content-Length first, then while streaming.
 */
export const POOL_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** How long a stopping worker lets in-flight jobs finish before abandoning them (SIGTERM). */
export const POOL_DRAIN_MS = 5000;

/** Reads a response body up to `max` bytes; larger bodies are cancelled and refused. */
export async function readCapped(res: Response, max = POOL_MAX_RESPONSE_BYTES): Promise<string> {
  const declared = Number(res.headers.get('content-length') ?? NaN);
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    throw new Error(`the control plane answer exceeds ${max} bytes`);
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`the control plane answer exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** An ISO timestamp the platform accepts, else null (a lease answer is not re-validated here). */
function validTimestamp(v: string | null): string | null {
  return v !== null && z.iso.datetime({ offset: true }).safeParse(v).success ? v : null;
}

export function createPoolClient(opts: PoolClientOptions) {
  const base = opts.apiUrl;
  const clock = opts.clock ?? systemClock;
  /** Aborted first when stopping: no new job is leased (open long-polls end). */
  const leasing = new AbortController();
  /** Aborted when in-flight jobs are abandoned (after the drain, or on revocation). */
  const stop = new AbortController();
  stop.signal.addEventListener('abort', () => leasing.abort(), { once: true });

  async function post(path: string, body: unknown, timeoutMs: number, signal = stop.signal) {
    const res = await fetch(new URL(path, base), {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      // Never follow a redirect with the token.
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (res.status === 401) throw new PoolTokenRejected('the pool token was rejected (revoked?)');
    return res;
  }

  /** A leased job, with when its request was sent and the control plane's Date header. */
  interface Leased {
    job: LeasedJob;
    sentAt: number;
    serverDate: string | null;
  }

  async function lease(): Promise<Leased | null> {
    const wait = opts.waitSeconds ?? 20;
    const sentAt = clock.now();
    const res = await post(
      '/v1/worker-pools/jobs/lease',
      { version: opts.version, waitSeconds: wait },
      (wait + 15) * 1000,
      leasing.signal,
    );
    if (res.status === 204) return null;
    if (!res.ok) throw new Error(`lease failed with HTTP ${res.status}`);
    const job = LeasedJob.parse(JSON.parse(await readCapped(res)));
    return { job, sentAt, serverDate: res.headers.get('date') };
  }

  /** Sends the answer; a 409 means the platform no longer wants it (cancelled, lease lost). */
  async function answer(job: LeasedJob, path: 'result' | 'fail', body: Record<string, unknown>) {
    const res = await post(
      `/v1/worker-pools/jobs/${job.jobId}/${path}`,
      { leaseId: job.leaseId, ...body },
      30_000,
    );
    if (res.status === 204) return;
    if (res.status === 409 || res.status === 404 || res.status === 413) {
      opts.log.warn({ jobId: job.jobId, status: res.status }, 'pool job answer refused');
      if (res.status === 413 && path === 'result')
        await answer(job, 'fail', {
          errorType: 'PoolJobFailed',
          message: 'the result exceeds 1 MB',
          retryable: false,
        });
      return;
    }
    throw new Error(`job ${path} failed with HTTP ${res.status}`);
  }

  /**
   * ADR-0162: tells the control plane that this worker stopped one attempt, and what it knew:
   * the last lease expiry it confirmed and the provider writes it had sent. Delivered in the
   * background and retried (a partitioned worker reports once it reconnects) until the platform
   * records it or refuses it, the token is rejected, the worker stops, or an hour has passed. The
   * platform keeps only the first delivery for an attempt, so a repeat is harmless.
   * ADR-0167: with a store, the report is persisted before its first delivery and dropped only
   * when it is recorded, refused or given up; a stopping or killed worker leaves it for the next
   * start (`resume`).
   */
  function reportStop(job: LeasedJob, body: StoredStopReportBody) {
    void (async () => {
      const saved = await opts.stopReports?.save({
        jobId: job.jobId,
        attempt: job.attempt,
        body,
        ttlMs: POOL_STOP_REPORT_TTL_MS,
      });
      await deliver(job.jobId, job.attempt, body, POOL_STOP_REPORT_TTL_MS, saved != null);
    })().catch((e: unknown) =>
      opts.log.warn({ jobId: job.jobId, err: (e as Error).message }, 'stop report failed'),
    );
  }

  /** Delivers one report until recorded, refused, given up (`remainingMs`) or the worker stops. */
  async function deliver(
    jobId: string,
    attempt: number,
    body: StoredStopReportBody,
    remainingMs: number,
    persisted: boolean,
  ) {
    const ctx = { jobId, attempt };
    const until = clock.now() + remainingMs;
    let delay = opts.stopReportRetryMs ?? 5_000;
    const drop = () => (persisted ? opts.stopReports?.remove(jobId, attempt) : undefined);
    const wait = (ms: number) =>
      new Promise<void>((res) => {
        const cancel = clock.setTimer(done, ms, { unref: true });
        function done() {
          cancel();
          stop.signal.removeEventListener('abort', done);
          res();
        }
        stop.signal.addEventListener('abort', done, { once: true });
      });
    while (!stop.signal.aborted) {
      try {
        const res = await post(`/v1/worker-pools/jobs/${jobId}/stopped`, body, 15_000);
        await res.body?.cancel().catch(() => undefined);
        if (res.ok) {
          opts.log.info(ctx, 'stop report delivered');
          await drop();
          return;
        }
        if (res.status < 500 && res.status !== 429) {
          opts.log.warn({ ...ctx, status: res.status }, 'stop report refused; not retried');
          await drop();
          return;
        }
      } catch (e) {
        // A rejected token or a stopping worker keeps a persisted report for the next start.
        if (e instanceof PoolTokenRejected || stop.signal.aborted) return;
      }
      if (clock.now() + delay > until) {
        opts.log.warn(ctx, 'stop report undelivered; given up');
        await drop();
        return;
      }
      await wait(delay);
      delay = Math.min(delay * 2, opts.stopReportRetryMaxMs ?? 60_000);
    }
  }

  /** ADR-0167: resumes this pool's persisted, unexpired stop reports (once, at start). */
  async function resume() {
    const store = opts.stopReports;
    if (!store) return;
    let pending;
    try {
      pending = await store.pending();
    } catch (e) {
      opts.log.warn({ err: (e as Error).message }, 'stop reports could not be read; none resumed');
      return;
    }
    for (const r of pending) {
      opts.log.info({ jobId: r.jobId, attempt: r.attempt }, 'resuming a persisted stop report');
      void deliver(
        r.jobId,
        r.attempt,
        r.body,
        Math.max(0, Date.parse(r.expiresAt) - Date.now()),
        true,
      ).catch((e: unknown) =>
        opts.log.warn({ jobId: r.jobId, err: (e as Error).message }, 'stop report failed'),
      );
    }
  }

  async function work({ job, sentAt, serverDate }: Leased) {
    const ctx = { jobId: job.jobId, kind: job.kind, attempt: job.attempt };
    // The job's own signal: the lease was lost (refused renewal, local expiry) or the worker stops.
    const lost = new AbortController();
    const signal = AbortSignal.any([lost.signal, stop.signal]);
    // ADR-0162: why this worker stopped the claim (null: it did not), and the last expiry it
    // confirmed, for its stop report.
    let stopped: 'lease_expired' | 'renewal_refused' | null = null;
    let confirmedUntil: string | null = job.leaseExpiresAt;
    // ADR-0155: armed on acquisition; only a validated renewal of this lease moves it.
    const deadline = new LeaseDeadline(
      sentAt,
      job.leaseExpiresAt,
      serverDate,
      () => {
        opts.log.warn(ctx, 'lease reached its last confirmed deadline; the job stops');
        stopped ??= 'lease_expired';
        lost.abort(new LeaseExpired());
      },
      { clock, ...(opts.leaseSafetyMs === undefined ? {} : { safetyMs: opts.leaseSafetyMs }) },
    );
    const renewal: { cancel?: () => void } = {};
    const renew = async () => {
      const sent = clock.now();
      try {
        const res = await post(
          `/v1/worker-pools/jobs/${job.jobId}/renew`,
          { leaseId: job.leaseId },
          15_000,
        );
        if (res.status === 409 || res.status === 404) {
          // The platform refused this lease: terminal, whatever a later answer says.
          if (!signal.aborted) stopped ??= 'renewal_refused';
          deadline.close();
          lost.abort(new LeaseExpired('the platform refused the lease renewal'));
          return;
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          opts.log.warn({ ...ctx, status: res.status }, 'lease renewal failed; will retry');
          return;
        }
        const body = Renewed.safeParse(JSON.parse(await readCapped(res)));
        if (!body.success) {
          opts.log.warn(ctx, 'lease renewal answer is invalid; the deadline is unchanged');
          return;
        }
        if (deadline.expired)
          opts.log.warn(ctx, 'lease renewal answered after the deadline; the claim stays lost');
        else if (deadline.confirm(sent, body.data.leaseExpiresAt, res.headers.get('date')))
          confirmedUntil = body.data.leaseExpiresAt;
      } catch (e) {
        if (e instanceof PoolTokenRejected) {
          deadline.close();
          lost.abort(e);
        } else if (!signal.aborted)
          opts.log.warn({ ...ctx, err: (e as Error).message }, 'lease renewal failed; will retry');
      }
    };
    const schedule = () => {
      renewal.cancel = clock.setTimer(() => {
        if (signal.aborted) return;
        // The next renewal is scheduled when this one is sent: a slow answer delays none.
        schedule();
        void renew();
      }, opts.renewEveryMs ?? 20_000);
    };
    try {
      if (signal.aborted) return; // expired on arrival: nothing starts
      schedule();
      let outcome: { path: 'result' | 'fail'; body: Record<string, unknown> };
      try {
        const running = poolJobHandler(opts.activities, job.kind)(job.input, signal);
        // A step that ignores the signal is abandoned at the deadline, never awaited past it.
        const ended = new Promise<never>((_, reject) => {
          if (signal.aborted) reject(signal.reason as Error);
          signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        });
        running.catch(() => undefined);
        ended.catch(() => undefined);
        const result = await Promise.race([running, ended]);
        outcome = { path: 'result', body: { result } };
      } catch (e) {
        if (signal.aborted) return;
        const failure =
          e instanceof PoolJobError
            ? { errorType: e.type, message: e.message, retryable: e.retryable }
            : {
                errorType: 'PoolJobFailed',
                message: (e instanceof Error && e.message) || 'the job failed',
                retryable: true,
              };
        opts.log.warn({ ...ctx, error: failure.errorType }, 'job failed');
        outcome = {
          path: 'fail',
          body: { ...failure, message: failure.message.slice(0, MAX_ERROR) },
        };
      }
      // A lost lease (refused, expired) or a stopping worker: nobody may answer under it.
      if (signal.aborted || deadline.expired) return;
      // A network failure here propagates to the loop; the lease then expires and the job is
      // leased again (at most three times).
      await answer(job, outcome.path, outcome.body);
    } finally {
      renewal.cancel?.();
      deadline.close();
      if (stopped)
        reportStop(job, {
          leaseId: job.leaseId,
          reason: stopped,
          confirmedLeaseExpiresAt: validTimestamp(confirmedUntil),
          mutations: mutationsSent(signal).filter(isProviderMutation).slice(0, STOP_MUTATIONS_MAX),
          version: opts.version,
        });
    }
  }

  async function loop(): Promise<void> {
    let backoff = 1000;
    while (!leasing.signal.aborted) {
      try {
        const leased = await lease();
        backoff = 1000;
        if (!leased) continue;
        const { job } = leased;
        opts.log.info({ jobId: job.jobId, kind: job.kind, attempt: job.attempt }, 'job leased');
        await work(leased);
      } catch (e) {
        if (e instanceof PoolTokenRejected) {
          // Revoked: every loop stops, and in-flight jobs are abandoned.
          stop.abort();
          throw e;
        }
        if (leasing.signal.aborted) return;
        opts.log.warn({ err: (e as Error).message }, 'job loop error; retrying');
        // Stopping wakes the back-off at once instead of waiting it out.
        await new Promise<void>((res) => {
          const cancel = clock.setTimer(done, backoff);
          function done() {
            cancel();
            leasing.signal.removeEventListener('abort', done);
            res();
          }
          leasing.signal.addEventListener('abort', done, { once: true });
        });
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  }

  return {
    /** Runs until stopped (`'stopped'`) or the token is rejected (`'rejected'`). */
    async run(): Promise<'stopped' | 'rejected'> {
      void resume();
      const loops = Array.from({ length: opts.concurrency ?? 4 }, () => loop());
      const settled = await Promise.allSettled(loops);
      const rejected = settled.some(
        (s) => s.status === 'rejected' && s.reason instanceof PoolTokenRejected,
      );
      stop.abort();
      return rejected ? 'rejected' : 'stopped';
    },
    /**
     * Stops leasing at once. In-flight jobs get `drainMs` to finish and answer (SIGTERM uses
     * POOL_DRAIN_MS); after that they are abandoned and their leases expire on the platform.
     */
    stop(drainMs = 0) {
      leasing.abort();
      if (drainMs <= 0) stop.abort();
      else clock.setTimer(() => stop.abort(), drainMs, { unref: true });
    },
    get stopped() {
      return leasing.signal.aborted;
    },
  };
}
