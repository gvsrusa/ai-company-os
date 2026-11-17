import { describe, expect, it } from 'vitest';
import { DomainError } from './errors.js';

describe('DomainError', () => {
  it('maps codes to SAD §8.3 HTTP statuses', () => {
    expect(new DomainError('not_found', 'x').status).toBe(404);
    expect(new DomainError('precondition_failed', 'x').status).toBe(412);
    expect(new DomainError('precondition_required', 'x').status).toBe(428);
    expect(new DomainError('conflict', 'x').status).toBe(409);
    expect(new DomainError('rate_limited', 'x').status).toBe(429);
  });
});
