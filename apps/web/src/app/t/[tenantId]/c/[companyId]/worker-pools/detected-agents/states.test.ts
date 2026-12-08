import { describe, expect, it } from 'vitest';
import { CLI_PROBE_IDS, type InstallationCliInventory } from '@aicos/contracts';
import { STATE, availability, detectedNow, explain, shortSha } from './states';

const at = '2026-12-07T10:00:00.000Z';
const inv = (o: Partial<InstallationCliInventory> = {}): InstallationCliInventory => ({
  poolId: crypto.randomUUID(),
  installationId: crypto.randomUUID(),
  poolStatus: 'active',
  installationStatus: 'active',
  online: true,
  lastSeenAt: at,
  checkedAt: at,
  latestReport: {
    reportId: crypto.randomUUID(),
    sequence: 1,
    observedAt: at,
    receivedAt: at,
    expiresAt: at,
    fresh: true,
  },
  backends: CLI_PROBE_IDS.map((probe) => ({
    probe,
    name: probe === 'codex' ? 'Codex' : probe,
    state: probe === 'codex' ? 'detected' : 'missing',
    latest:
      probe === 'codex'
        ? {
            status: 'detected',
            version: '0.172.0',
            executableSha256: `sha256:${'a'.repeat(64)}`,
            failure: null,
            reportId: crypto.randomUUID(),
            receivedAt: at,
            expiresAt: at,
          }
        : null,
    lastDetected: null,
    executableReplaced: false,
    compatibleRunner: null,
    certified: false,
    eligibleNow: false,
  })),
  ...o,
});

describe('detected agents states (Cowork 11)', () => {
  it('names every state and keeps only a current detection positive', () => {
    expect(Object.keys(STATE).sort()).toEqual(
      [
        'detected',
        'failed',
        'missing',
        'neverProbed',
        'offline',
        'revoked',
        'stale',
        'timedOut',
        'unsupportedProbe',
      ].sort(),
    );
    const positive = Object.entries(STATE).filter(([, s]) => s.badge === 'healthy');
    expect(positive.map(([k]) => k)).toEqual(['detected']);
  });

  it('derives the installation line in priority order', () => {
    expect(availability(inv())).toEqual({ text: 'Current', badge: 'healthy' });
    expect(availability(inv({ online: false })).text).toBe('Offline');
    expect(availability(inv({ latestReport: null })).text).toBe('Never probed');
    expect(availability(inv({ installationStatus: 'revoked', online: false })).text).toBe(
      'Revoked',
    );
    expect(availability(inv({ poolStatus: 'revoked' })).text).toBe('Pool revoked');
    const stale = inv();
    stale.latestReport!.fresh = false;
    expect(availability(stale).text).toBe('Stale');
  });

  it('lists what is detected now and explains failures without raw output', () => {
    expect(detectedNow(inv())).toEqual(['Codex 0.172.0']);
    const i = inv();
    i.backends[1] = { ...i.backends[1]!, state: 'stale' };
    expect(detectedNow(i)).toEqual([]);
    const codex = inv().backends[1]!;
    const failed = {
      ...codex,
      state: 'failed' as const,
      latest: {
        ...codex.latest!,
        status: 'failed' as const,
        version: null,
        failure: 'outputTooLarge' as const,
      },
    };
    expect(explain(failed)).toContain('too large');
    expect(shortSha(`sha256:${'b'.repeat(64)}`)).toBe('b'.repeat(12));
  });
});
