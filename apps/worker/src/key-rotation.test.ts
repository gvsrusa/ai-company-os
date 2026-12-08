import { describe, expect, it } from 'vitest';
import { ModelError } from '@aicos/agent-runtime';
import { backoffSecs, DEFAULT_BACKOFF_SECS, MAX_BACKOFF_SECS, outcome } from './key-rotation.js';

const refused = (status?: number) => new ModelError('refused', false, 'refused', undefined, status);

describe('key-group rotation outcomes (ADR-0225 item 7)', () => {
  it('only a definitive pre-billing refusal releases and rotates', () => {
    expect(outcome(refused(401))).toEqual({
      disposition: 'invalidCredential',
      code: 'credential_refused',
      reservation: 'released',
      rotate: true,
    });
    expect(outcome(refused(403)).disposition).toBe('invalidCredential');
    expect(outcome(refused(404))).toMatchObject({ disposition: 'notEntitled', rotate: true });
    expect(outcome(refused(429))).toMatchObject({ disposition: 'rateLimited', rotate: true });
    expect(outcome(refused(400))).toMatchObject({
      disposition: 'failed',
      reservation: 'released',
      rotate: false,
    });
    expect(outcome(refused(302))).toMatchObject({ code: 'redirected', rotate: false });
    expect(outcome(refused())).toMatchObject({ disposition: 'failed', rotate: false });
  });

  it('anything that may have been processed keeps the hold and stops', () => {
    for (const e of [
      new ModelError('503', true, 'unknown', undefined, 503),
      new ModelError('timeout', true, 'unknown'),
      new Error('lost'),
    ])
      expect(outcome(e)).toEqual({
        disposition: 'ambiguous',
        code: 'provider_error',
        reservation: 'kept',
        rotate: false,
      });
    expect(outcome(new ModelError('down', true, 'not_sent'))).toMatchObject({
      disposition: 'unreachable',
      reservation: 'released',
      rotate: false,
    });
  });

  it('bounds the backoff like the Rust classification', () => {
    expect(backoffSecs('7')).toBe(7);
    expect(backoffSecs(' 0 ')).toBe(1);
    expect(backoffSecs('999999')).toBe(MAX_BACKOFF_SECS);
    expect(backoffSecs('Wed, 21 Oct 2015 07:28:00 GMT')).toBe(DEFAULT_BACKOFF_SECS);
    expect(backoffSecs(undefined)).toBe(DEFAULT_BACKOFF_SECS);
  });
});
