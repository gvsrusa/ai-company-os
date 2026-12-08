import { describe, expect, it } from 'vitest';
import {
  CLI_PROBE_IDS,
  CliInventoryReport,
  CliProbeObservation,
  InstallationCliInventory,
} from './index.js';

const sha = `sha256:${'a'.repeat(64)}`;
const obs = (o: Record<string, unknown> = {}) => ({
  probe: 'codex',
  status: 'detected',
  version: '0.172.0',
  executableSha256: sha,
  failure: null,
  ...o,
});
const report = (o: Record<string, unknown> = {}) => ({
  reportId: crypto.randomUUID(),
  sequence: 1_765_100_000_000,
  observedAt: '2026-12-07T10:00:00.000Z',
  expiresInSeconds: 1800,
  observations: [obs()],
  ...o,
});

describe('CLI inventory contracts (ADR-0220)', () => {
  it('accepts a bounded report of the fixed catalog', () => {
    expect(CliInventoryReport.safeParse(report()).success).toBe(true);
    expect(
      CliInventoryReport.safeParse(
        report({
          observations: CLI_PROBE_IDS.map((probe) => ({
            probe,
            status: 'missing',
            version: null,
            executableSha256: null,
            failure: null,
          })),
        }),
      ).success,
    ).toBe(true);
  });

  it('refuses claims a probe cannot make and untrusted metadata', () => {
    for (const o of [
      obs({ executableSha256: null }),
      obs({ failure: 'nonZeroExit' }),
      obs({ status: 'missing' }),
      obs({ status: 'failed', version: null, failure: null }),
      obs({ status: 'missing', version: null, executableSha256: sha }),
      obs({ status: 'timedOut', version: null, failure: 'nonZeroExit' }),
      obs({ version: 'codex-cli 0.172.0' }),
      obs({ version: '/usr/local/bin/codex' }),
      obs({ version: '1.0.0\u001b[0m' }),
      obs({ probe: 'aider' }),
      obs({ status: 'certified' }),
      { ...obs(), eligible: true },
    ])
      expect(CliProbeObservation.safeParse(o).success, JSON.stringify(o)).toBe(false);
    for (const r of [
      report({ observations: [] }),
      report({ observations: [obs(), obs()] }),
      report({ expiresInSeconds: 86_400 }),
      report({ sequence: 0 }),
      report({ certified: true }),
      report({ observedAt: 'yesterday' }),
    ])
      expect(CliInventoryReport.safeParse(r).success).toBe(false);
  });

  it('reads every catalog entry with server-derived certification and eligibility', () => {
    const backend = (probe: string) => ({
      probe,
      name: probe,
      state: 'neverProbed',
      latest: null,
      lastDetected: null,
      executableReplaced: false,
      compatibleRunner: null,
      certified: false,
      eligibleNow: false,
    });
    const read = {
      poolId: crypto.randomUUID(),
      installationId: crypto.randomUUID(),
      poolStatus: 'active',
      installationStatus: 'active',
      online: true,
      lastSeenAt: null,
      checkedAt: '2026-12-07T10:00:00.000Z',
      latestReport: null,
      backends: CLI_PROBE_IDS.map(backend),
    };
    expect(InstallationCliInventory.safeParse(read).success).toBe(true);
    expect(
      InstallationCliInventory.safeParse({ ...read, backends: read.backends.slice(1) }).success,
    ).toBe(false);
  });
});
