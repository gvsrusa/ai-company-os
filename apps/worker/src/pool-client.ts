import { POOL_JOB_KINDS } from '@aicos/domain';
import type { Logger } from 'pino';
import { z } from 'zod';
import { LeaseDeadline, LeaseExpired, systemClock, type LeaseClock } from './lease-deadline.js';
import { PoolJobError, poolJobHandler, type PoolActivities } from './pool.js';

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
}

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

  async function work({ job, sentAt, serverDate }: Leased) {
    const ctx = { jobId: job.jobId, kind: job.kind, attempt: job.attempt };
    // The job's own signal: the lease was lost (refused renewal, local expiry) or the worker stops.
    const lost = new AbortController();
    const signal = AbortSignal.any([lost.signal, stop.signal]);
    // ADR-0155: armed on acquisition; only a validated renewal of this lease moves it.
    const deadline = new LeaseDeadline(
      sentAt,
      job.leaseExpiresAt,
      serverDate,
      () => {
        opts.log.warn(ctx, 'lease reached its last confirmed deadline; the job stops');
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
        else deadline.confirm(sent, body.data.leaseExpiresAt, res.headers.get('date'));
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
