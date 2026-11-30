import { NativeRateLimiter } from '@aicos/backend-native';
import { DomainError } from '@aicos/domain';

/**
 * Fixed-window per-key limiter.
 * ponytail: in-process memory, correct for a single API instance only; move to Postgres/Redis
 * when the API runs with more than one replica.
 */
export class RateLimiter {
  private readonly limiter: NativeRateLimiter;
  constructor(
    limit: number,
    windowMs: number,
    private readonly now: () => number = Date.now,
  ) {
    this.limiter = new NativeRateLimiter(limit, windowMs);
  }

  consume(key: string): void {
    if (!this.limiter.consume(key, this.now())) {
      throw new DomainError('rate_limited', 'Too many requests. Retry later.');
    }
  }
}
