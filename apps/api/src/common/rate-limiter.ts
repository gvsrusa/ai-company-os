import { DomainError } from '@aicos/domain';

/**
 * Fixed-window per-key limiter.
 * ponytail: in-process memory, correct for a single API instance only; move to Postgres/Redis
 * when the API runs with more than one replica.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  consume(key: string): void {
    const t = this.now();
    const w = this.windows.get(key);
    if (!w || w.resetAt <= t) {
      if (this.windows.size > 10_000) this.sweep(t);
      this.windows.set(key, { count: 1, resetAt: t + this.windowMs });
      return;
    }
    if (w.count >= this.limit)
      throw new DomainError('rate_limited', 'Too many requests. Retry later.');
    w.count += 1;
  }

  private sweep(t: number): void {
    for (const [k, w] of this.windows) if (w.resetAt <= t) this.windows.delete(k);
  }
}
