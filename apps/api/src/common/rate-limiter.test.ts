import { describe, expect, it } from 'vitest';
import { RateLimiter } from './rate-limiter.js';

describe('RateLimiter', () => {
  it('allows `limit` calls per window per key, then 429s, then resets', () => {
    let now = 0;
    const rl = new RateLimiter(2, 1000, () => now);
    rl.consume('a');
    rl.consume('a');
    expect(() => rl.consume('a')).toThrow(expect.objectContaining({ code: 'rate_limited' }));
    rl.consume('b');
    now = 1000;
    expect(() => rl.consume('a')).not.toThrow();
  });
});
