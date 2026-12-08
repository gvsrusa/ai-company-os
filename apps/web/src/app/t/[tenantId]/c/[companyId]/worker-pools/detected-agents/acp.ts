import type {
  AcpCheck,
  AcpHandshakeAttempt,
  AcpRegistration,
  AcpRegistrationState,
} from '@aicos/contracts';

/**
 * Cowork 12b / ADR-0236: what an operator may conclude about a custom ACP registration, in
 * words. Only a certified mode is a positive state; a successful handshake is not.
 */
export const ACP_STATE: Record<AcpRegistrationState, { text: string; badge: string }> = {
  unresolved: { text: 'Not resolved', badge: 'pending' },
  unchecked: { text: 'Not tested', badge: 'pending' },
  missingExecutable: { text: 'Executable missing', badge: 'failed' },
  offline: { text: 'Offline', badge: 'offline' },
  authenticationRequired: { text: 'Login required', badge: 'failed' },
  incompatible: { text: 'Incompatible', badge: 'failed' },
  refused: { text: 'Test refused', badge: 'none' },
  failed: { text: 'Test failed', badge: 'failed' },
  drifted: { text: 'Drifted', badge: 'failed' },
  retestRequired: { text: 'Repaired, retest required', badge: 'pending' },
  handshaken: { text: 'Handshake only', badge: 'pending' },
  certified: { text: 'Certified', badge: 'healthy' },
  revoked: { text: 'Revoked', badge: 'revoked' },
};

export function explainAcp(r: AcpRegistration): string {
  switch (r.state) {
    case 'unresolved':
      return 'The installation has not resolved this revision’s executable yet, or its resolution expired.';
    case 'unchecked':
      return 'Resolved by the installation; no handshake has been requested for this revision.';
    case 'missingExecutable':
      return 'The installation found no executable file at the registered path. Repair the path or install the agent.';
    case 'offline':
      return 'The installation is offline, or the agent did not answer the handshake.';
    case 'authenticationRequired':
      return 'The agent answered but needs a login. Add a credential reference and repair, then retest.';
    case 'incompatible':
      return 'The agent does not speak ACP version 1 as this adapter does.';
    case 'refused':
      return 'The latest handshake was refused before anything ran (see its reason).';
    case 'failed':
      return 'The latest handshake timed out, stopped or produced malformed output.';
    case 'drifted':
      return 'Another executable is now at the path than the one last reviewed; review it and retest.';
    case 'retestRequired':
      return 'The registration was repaired; earlier results apply to the previous revision only.';
    case 'handshaken':
      return 'The agent answered the handshake. No mode is certified: a handshake proves the protocol, not a task.';
    case 'certified':
      return 'At least one mode passed a bounded task on this exact executable and invocation.';
    case 'revoked':
      return 'The registration, its installation or its pool is revoked; it is kept as history.';
  }
}

export const ACP_CHECK_LABEL: Record<AcpCheck['check'], string> = {
  installationActive: 'Installation and pool active',
  installationOnline: 'Installation online',
  executableResolved: 'Executable resolved',
  transportSupported: 'Transport supported',
  credentialReferencesCurrent: 'Credential references current',
  isolatingRuntime: 'Isolating runtime (2a)',
  brokerModelEffects: 'Broker mediates model calls (2b)',
  brokerToolEffects: 'Broker mediates tool calls (2b)',
  credentialCutoff: 'Credential cutoff (2b)',
  replacementDrain: 'Replacement and drain (2b)',
};

export const ACP_OUTCOME: Record<AcpHandshakeAttempt['outcome'], { text: string; badge: string }> =
  {
    refused: { text: 'Refused', badge: 'none' },
    handshaken: { text: 'Handshake succeeded', badge: 'pending' },
    missingExecutable: { text: 'Executable missing', badge: 'failed' },
    offline: { text: 'No answer', badge: 'failed' },
    authenticationRequired: { text: 'Login required', badge: 'failed' },
    incompatible: { text: 'Incompatible', badge: 'failed' },
    malformedOutput: { text: 'Malformed output', badge: 'failed' },
    timedOut: { text: 'Timed out', badge: 'failed' },
    stopped: { text: 'Stopped', badge: 'none' },
  };

export const CHANGE_LABEL: Record<AcpRegistration['repairChanges'][number]['field'], string> = {
  executablePath: 'Executable',
  arguments: 'Arguments',
  transport: 'Transport',
  credentialReferences: 'Credential references',
};

/** How many handshake prerequisites are unmet, as words. */
export function acpUnmetSummary(checks: AcpCheck[]): string {
  const unmet = checks.filter((c) => !c.met).length;
  if (unmet === 0) return 'Every prerequisite is met.';
  return `${unmet} of ${checks.length} prerequisites unmet.`;
}

/** The missing proofs that keep the handshake action from running anything now. */
export function handshakeBlockers(r: AcpRegistration): string[] {
  return r.checks.filter((c) => !c.met).map((c) => ACP_CHECK_LABEL[c.check]);
}

/** One argument per line → argument vector (blank lines dropped, nothing else interpreted). */
export function parseArguments(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

/**
 * `ENV_NAME=SECRET_NAME` per line → credential references. A `vault:` prefix on the secret is
 * accepted. Lines that do not have that shape are returned in `invalid` (never guessed).
 */
export function parseReferences(raw: string): {
  refs: { env: string; secret: string }[];
  invalid: string[];
} {
  const refs: { env: string; secret: string }[] = [];
  const invalid: string[] = [];
  for (const line of raw.split(/\r?\n/).map((l) => l.trim())) {
    if (!line) continue;
    const m = /^([A-Z][A-Z0-9_]*)\s*=\s*(?:vault:)?([A-Z][A-Z0-9_]*)$/.exec(line);
    if (m?.[1] && m[2]) refs.push({ env: m[1], secret: m[2] });
    else invalid.push(line);
  }
  return { refs, invalid };
}

/** The references of a revision, as the form writes them. */
export function referencesText(r: AcpRegistration['current']): string {
  return r.credentialReferences.map((c) => `${c.env}=${c.secretName}`).join('\n');
}
