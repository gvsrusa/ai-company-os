/**
 * The local deadline of one private-pool lease (ADR-0155). A private worker may keep starting
 * steps of a leased job only while it holds a lease the control plane confirmed. The deadline is
 * armed on acquisition and moved only by a validated renewal of the same lease; a failed or lost
 * renewal leaves the last confirmed deadline in force. Reaching it is terminal for the claim: a
 * renewal answered after expiry never revives it.
 *
 * Timing is conservative against network delay and clock skew. The granted span is measured on
 * the control plane's own clock (its `leaseExpiresAt` minus its `Date` header, capped at the
 * platform's lease length) and counted on this machine's monotonic clock from the moment the
 * granting request was SENT, so neither the time in flight nor a wall-clock difference between
 * the two machines can lengthen it. A safety margin covers the `Date` header's one-second
 * resolution and a late timer.
 */

/** The platform's lease length (pool job lease functions: `now() + interval '60 seconds'`). */
export const POOL_LEASE_MAX_MS = 60_000;
/** Subtracted from every granted span: Date-header rounding (≤ 1 s) and timer lateness. */
export const POOL_LEASE_SAFETY_MS = 2_000;

export interface LeaseClock {
  /** Monotonic milliseconds (never the wall clock). */
  now(): number;
  /** Runs `fn` after `ms`; returns a cancel function. `unref`: does not keep the process alive. */
  setTimer(fn: () => void, ms: number, opts?: { unref?: boolean }): () => void;
}

export const systemClock: LeaseClock = {
  now: () => performance.now(),
  setTimer: (fn, ms, opts) => {
    const t = setTimeout(fn, ms);
    if (opts?.unref) t.unref();
    return () => clearTimeout(t);
  },
};

/** Why a job's signal was aborted because its lease ended locally. */
export class LeaseExpired extends Error {
  constructor(message = 'the lease reached its last confirmed deadline') {
    super(message);
    this.name = 'LeaseExpired';
  }
}

/**
 * The span the control plane granted, on its own clock: `leaseExpiresAt` minus the response's
 * `Date` header, within [0, maxMs]. Without a usable `Date` header the platform's lease length
 * is assumed; an unparsable expiry grants nothing.
 */
export function grantedSpanMs(
  leaseExpiresAt: string,
  serverDate: string | null,
  maxMs = POOL_LEASE_MAX_MS,
): number {
  const expires = Date.parse(leaseExpiresAt);
  if (!Number.isFinite(expires)) return 0;
  const date = serverDate === null ? NaN : Date.parse(serverDate);
  const span = Number.isFinite(date) ? expires - date : maxMs;
  return Math.max(0, Math.min(maxMs, span));
}

export interface LeaseDeadlineOptions {
  clock?: LeaseClock;
  maxMs?: number;
  safetyMs?: number;
}

export class LeaseDeadline {
  readonly #clock: LeaseClock;
  readonly #maxMs: number;
  readonly #safetyMs: number;
  readonly #onExpire: () => void;
  #deadline = -Infinity;
  #expired = false;
  #closed = false;
  #cancel: (() => void) | null = null;

  /**
   * Armed from the acquisition: `sentAt` is the clock reading when the lease request was sent.
   * A lease that grants no usable span is expired at once (`onExpire` runs synchronously).
   */
  constructor(
    sentAt: number,
    leaseExpiresAt: string,
    serverDate: string | null,
    onExpire: () => void,
    opts: LeaseDeadlineOptions = {},
  ) {
    this.#clock = opts.clock ?? systemClock;
    this.#maxMs = opts.maxMs ?? POOL_LEASE_MAX_MS;
    this.#safetyMs = opts.safetyMs ?? POOL_LEASE_SAFETY_MS;
    this.#onExpire = onExpire;
    this.confirm(sentAt, leaseExpiresAt, serverDate);
    if (!this.#cancel) this.#expire();
  }

  /** True once the claim ended (terminal). Also true when the deadline passed but the timer is late. */
  get expired(): boolean {
    if (!this.#expired && !this.#closed && this.#cancel && this.#clock.now() >= this.#deadline)
      this.#expire();
    return this.#expired;
  }

  /** Milliseconds until the last confirmed deadline (0 once expired). */
  remainingMs(): number {
    return this.expired ? 0 : Math.max(0, this.#deadline - this.#clock.now());
  }

  /**
   * A validated renewal of this lease, sent at `sentAt`. Moves the deadline only forward (an
   * older answer arriving after a newer one changes nothing) and never after expiry or close.
   * Returns whether the deadline moved.
   */
  confirm(sentAt: number, leaseExpiresAt: string, serverDate: string | null): boolean {
    if (this.#closed || this.expired) return false;
    const candidate =
      sentAt + grantedSpanMs(leaseExpiresAt, serverDate, this.#maxMs) - this.#safetyMs;
    if (candidate <= this.#deadline) return false;
    const now = this.#clock.now();
    if (candidate <= now) return false;
    this.#deadline = candidate;
    this.#arm(candidate - now);
    return true;
  }

  #arm(ms: number) {
    this.#cancel?.();
    this.#cancel = this.#clock.setTimer(() => {
      if (this.#closed || this.#expired) return;
      const left = this.#deadline - this.#clock.now();
      if (left <= 0) this.#expire();
      else this.#arm(left);
    }, ms);
  }

  /** The job ended: no more timers, and nothing can confirm or expire it any more. */
  close(): void {
    this.#closed = true;
    this.#cancel?.();
    this.#cancel = null;
  }

  #expire() {
    if (this.#expired) return;
    this.#expired = true;
    this.#cancel?.();
    this.#cancel = null;
    this.#onExpire();
  }
}
