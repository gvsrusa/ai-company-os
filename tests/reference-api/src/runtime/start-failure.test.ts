import { describe, expect, it } from 'vitest';
import { ServiceError } from '@temporalio/client';
import { startFailure } from './runtime.service.js';

const grpc = (code: number, details: string) =>
  new ServiceError('Failed to start Workflow', {
    cause: Object.assign(new Error(details), { code, details }),
  });

describe('startFailure (ADR-0065)', () => {
  it('a connection that was never established sent nothing', () => {
    expect(
      startFailure(grpc(14, 'No connection established. Last error: connect ECONNREFUSED')),
    ).toBe('unreachable');
  });

  it('Temporal answering no is a definitive refusal', () => {
    for (const code of [3, 5, 7, 9]) expect(startFailure(grpc(code, 'no'))).toBe('refused');
  });

  it('timeouts, dropped connections and unknown errors may have been accepted', () => {
    expect(startFailure(grpc(4, 'Deadline exceeded'))).toBe('ambiguous');
    expect(startFailure(grpc(14, 'Connection dropped'))).toBe('ambiguous');
    expect(startFailure(grpc(13, 'internal'))).toBe('ambiguous');
    expect(startFailure(new Error('socket hang up'))).toBe('ambiguous');
    expect(startFailure('weird')).toBe('ambiguous');
  });
});
