import type { CliBackendInventory, InstallationCliInventory } from '@aicos/contracts';

/**
 * Cowork 11 / ADR-0220: what an operator may conclude about one detected CLI agent, in words.
 * `badge` is the `StatusBadge` status: only a fresh, attributable detection is a positive state;
 * expiry, an offline host and revocation keep the historical observation and read as lost
 * availability.
 */
export const STATE: Record<CliBackendInventory['state'], { text: string; badge: string }> = {
  detected: { text: 'Detected', badge: 'healthy' },
  missing: { text: 'Not installed', badge: 'none' },
  failed: { text: 'Probe failed', badge: 'failed' },
  timedOut: { text: 'Probe timed out', badge: 'failed' },
  unsupportedProbe: { text: 'No probe', badge: 'none' },
  neverProbed: { text: 'Never probed', badge: 'none' },
  stale: { text: 'Stale', badge: 'expired' },
  offline: { text: 'Offline', badge: 'offline' },
  revoked: { text: 'Revoked', badge: 'revoked' },
};

/** Why a probe that found its executable failed. */
type Failure = NonNullable<NonNullable<CliBackendInventory['latest']>['failure']>;
export const FAILURE: Record<Failure, string> = {
  nonZeroExit: 'the version command exited with an error',
  unrecognizedOutput: 'the version output was not recognized',
  outputTooLarge: 'the version output was too large',
  notExecutable: 'the file is not executable',
  spawnFailed: 'the version command could not start',
};

/** One sentence explaining the state, for the record's row. */
export function explain(b: CliBackendInventory): string {
  const failure = b.latest?.failure ? FAILURE[b.latest.failure] : undefined;
  switch (b.state) {
    case 'detected':
      return 'Found by the latest report, which is still current.';
    case 'missing':
      return 'The latest report confirmed it is not installed on the worker’s PATH.';
    case 'failed':
      return `The executable was found, but ${failure ?? 'the probe failed'}.`;
    case 'timedOut':
      return 'The executable was found, but its version command did not answer in time.';
    case 'unsupportedProbe':
      return 'No metadata-only version check is known for it, so the worker does not run it.';
    case 'neverProbed':
      return 'This installation has not reported its CLI agents yet.';
    case 'stale':
      return 'The latest report expired; the worker has not reported since.';
    case 'offline':
      return 'The installation has not sent a heartbeat in the last two minutes.';
    case 'revoked':
      return 'The installation or its pool is revoked; what it reported is kept as history.';
  }
}

/** The short digest shown in tables (the full digest is in the record's title). */
export const shortSha = (sha: string) => sha.replace(/^sha256:/, '').slice(0, 12);

/** Catalog entries currently detected, as "Codex 0.172.0" words. */
export function detectedNow(inv: InstallationCliInventory): string[] {
  return inv.backends.flatMap((b) =>
    b.state === 'detected' && b.latest?.version ? [`${b.name} ${b.latest.version}`] : [],
  );
}

/** The installation-level availability line (not per backend). */
export function availability(inv: InstallationCliInventory): { text: string; badge: string } {
  if (inv.poolStatus === 'revoked') return { text: 'Pool revoked', badge: 'revoked' };
  if (inv.installationStatus === 'revoked') return { text: 'Revoked', badge: 'revoked' };
  if (!inv.latestReport) return { text: 'Never probed', badge: 'none' };
  if (!inv.online) return { text: 'Offline', badge: 'offline' };
  if (!inv.latestReport.fresh) return { text: 'Stale', badge: 'expired' };
  return { text: 'Current', badge: 'healthy' };
}

export const detectedHref = (
  tenantId: string,
  companyId: string,
  poolId: string,
  installationId: string,
) =>
  `/t/${encodeURIComponent(tenantId)}/c/${encodeURIComponent(companyId)}/worker-pools/detected-agents/${encodeURIComponent(poolId)}/${encodeURIComponent(installationId)}`;
