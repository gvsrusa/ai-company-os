import type {
  HarnessAttempt,
  HarnessBackendCertification,
  HarnessCheck,
  HarnessTupleState,
} from '@aicos/contracts';

/**
 * Cowork 12 / ADR-0229: what an operator may conclude about one harness tuple, in words. Only a
 * current certification is a positive state; drift and revocation read as lost certification.
 */
export const TUPLE_STATE: Record<HarnessTupleState, { text: string; badge: string }> = {
  notDetected: { text: 'Not detected', badge: 'none' },
  detected: { text: 'Detected, not eligible for a test', badge: 'none' },
  offline: { text: 'Offline', badge: 'offline' },
  unsupported: { text: 'No adapter', badge: 'none' },
  eligibleForTest: { text: 'Eligible for a test', badge: 'pending' },
  certified: { text: 'Certified', badge: 'healthy' },
  drifted: { text: 'Drifted', badge: 'failed' },
  revoked: { text: 'Revoked', badge: 'revoked' },
};

export function explainTuple(b: HarnessBackendCertification): string {
  switch (b.state) {
    case 'notDetected':
      return 'The installation’s current report does not detect it.';
    case 'detected':
      return 'Detected, but a prerequisite of a certification test is unmet (see the checks).';
    case 'offline':
      return 'The installation is offline or its latest report expired, so nothing is current.';
    case 'unsupported':
      return 'No harness adapter exists for it; it is never offered to run.';
    case 'eligibleForTest':
      return 'Every prerequisite is met; a certification test may run.';
    case 'certified':
      return 'A current certification matches the detected binary and version.';
    case 'drifted':
      return 'The certified binary or version is no longer the one detected; the certification no longer applies.';
    case 'revoked':
      return 'The installation, its pool or the certification of this binary is revoked.';
  }
}

export const CHECK_LABEL: Record<HarnessCheck['check'], string> = {
  installationActive: 'Installation and pool active',
  installationOnline: 'Installation online',
  binaryDetected: 'Binary detected',
  adapterSupportsVersion: 'Adapter pins this version',
  isolatingRuntime: 'Isolating runtime (2a)',
  brokerModelEffects: 'Broker mediates model calls (2b)',
  brokerToolEffects: 'Broker mediates MCP tool calls (2b)',
  credentialCutoff: 'Credential cutoff (2b)',
  replacementDrain: 'Replacement and drain (2b)',
};

export const OBSERVED_BY: Record<HarnessCheck['observedBy'], string> = {
  platform: 'Observed by the platform',
  customerHost: 'Reported by the customer host',
  notObserved: 'Not observed',
};

export const OUTCOME: Record<HarnessAttempt['outcome'], { text: string; badge: string }> = {
  refused: { text: 'Refused', badge: 'none' },
  passed: { text: 'Passed', badge: 'healthy' },
  failed: { text: 'Failed', badge: 'failed' },
  deniedTool: { text: 'Denied tool', badge: 'failed' },
  malformedOutput: { text: 'Malformed output', badge: 'failed' },
  timedOut: { text: 'Timed out', badge: 'failed' },
  stopped: { text: 'Stopped', badge: 'none' },
  workerLost: { text: 'Worker lost', badge: 'failed' },
};

export const USAGE: Record<HarnessAttempt['usage']['disposition'], string> = {
  none: 'Nothing ran, nothing charged',
  known: 'Usage reported',
  unknown: 'Usage unknown',
  fenced: 'Settled against the reservation',
};

/** How many prerequisites are unmet, as words. */
export function unmetSummary(checks: HarnessCheck[]): string {
  const unmet = checks.filter((c) => !c.met).length;
  if (checks.length === 0) return 'No prerequisites apply.';
  if (unmet === 0) return 'Every prerequisite is met.';
  return `${unmet} of ${checks.length} prerequisites unmet.`;
}
