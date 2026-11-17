import { describe, expect, it, vi } from 'vitest';
import { chunk, CHUNK_SIZE, seal, sealKey, unseal } from './seal';

const key = sealKey('test-only-session-secret-0123456789');

describe('session sealing (ADR-0016)', () => {
  it('round-trips a payload', async () => {
    const t = await seal({ sub: 'u1', accessToken: 'a' }, key, 60);
    expect(await unseal(t, key)).toMatchObject({ sub: 'u1', accessToken: 'a' });
  });
  it('does not expose plaintext', async () => {
    const t = await seal({ accessToken: 'very-secret-token' }, key, 60);
    expect(t).not.toContain('very-secret-token');
    expect(Buffer.from(t.split('.').join(''), 'base64url').toString('latin1')).not.toContain(
      'very-secret-token',
    );
  });
  it('rejects tampering, wrong key and expiry', async () => {
    const t = await seal({ sub: 'u1' }, key, 60);
    const parts = t.split('.');
    parts[3] = parts[3]!.slice(0, -2) + (parts[3]!.endsWith('AA') ? 'BB' : 'AA');
    expect(await unseal(parts.join('.'), key)).toBeNull();
    expect(await unseal(t, sealKey('another-secret-another-secret-0000'))).toBeNull();
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 120_000);
    expect(await unseal(t, key)).toBeNull();
    vi.useRealTimers();
  });
  it('chunks large values under the cookie limit and reassembles exactly', async () => {
    const big = await seal(
      { accessToken: 'x'.repeat(5000), refreshToken: 'y'.repeat(2000) },
      key,
      60,
    );
    const parts = chunk(big);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(CHUNK_SIZE);
    expect(parts.join('')).toBe(big);
  });
});
