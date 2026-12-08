import type {
  GatewayCheck,
  GatewayModeTest,
  GatewayPeer,
  GatewayPeerState,
} from '@aicos/contracts';

/**
 * Cowork 12c / ADR-0241: what an operator may conclude about a remote OpenClaw gateway route, in
 * words. "Paired" names the pinned peer only: no mode is ever certified while live remote use is
 * not qualified.
 */
export const GATEWAY_STATE: Record<GatewayPeerState, { text: string; badge: string }> = {
  awaitingClaim: { text: 'Awaiting claim', badge: 'pending' },
  challengeExpired: { text: 'Pairing expired', badge: 'failed' },
  paired: { text: 'Paired', badge: 'pending' },
  installationOffline: { text: 'Installation offline', badge: 'offline' },
  unreachable: { text: 'Unreachable', badge: 'failed' },
  credentialsRequired: { text: 'Credentials required', badge: 'failed' },
  identityChanged: { text: 'Identity changed', badge: 'failed' },
  installationRevoked: { text: 'Installation revoked', badge: 'revoked' },
  disconnected: { text: 'Disconnected', badge: 'none' },
  revoked: { text: 'Revoked', badge: 'revoked' },
};

export function explainGateway(p: GatewayPeer): string {
  switch (p.state) {
    case 'awaitingClaim':
      return 'A pairing text is open. Paste it on the installation’s host; the installation connects to the endpoint itself and claims it.';
    case 'challengeExpired':
      return 'The pairing text expired before the installation claimed it. Pair again for a fresh one.';
    case 'paired':
      return 'The installation observed this peer and pinned it. No mode is qualified for live use.';
    case 'installationOffline':
      return 'The installation has not sent a heartbeat recently, so the route cannot be checked now.';
    case 'unreachable':
      return 'At its latest reconnect the installation could not reach the gateway.';
    case 'credentialsRequired':
      return 'The gateway asked for credentials this route does not hold. Pair again with a credential secret.';
    case 'identityChanged':
      return 'The installation saw a different peer than the one pinned. Nothing trusts the new peer until you pair again.';
    case 'installationRevoked':
      return 'The installation or its pool is revoked; the route is kept as history.';
    case 'disconnected':
      return 'Disconnected: anything pinned to the earlier generation is fenced. Pair again to use the route.';
    case 'revoked':
      return 'Revoked: the route can never be used again. Its records are kept.';
  }
}

export const GATEWAY_CHECK_LABEL: Record<GatewayCheck['check'], string> = {
  installationActive: 'Installation and pool active',
  installationOnline: 'Installation online',
  routeCurrent: 'Route current',
  peerIdentityConfirmed: 'Peer identity confirmed',
  credentialsCurrent: 'Credentials current',
  liveTransportQualified: 'Live gateway transport qualified',
  brokerMediation: 'Broker mediation of peer effects',
};

export const TEST_OUTCOME: Record<GatewayModeTest['outcome'], { text: string; badge: string }> = {
  refused: { text: 'Refused', badge: 'none' },
  passed: { text: 'Passed', badge: 'healthy' },
  failed: { text: 'Failed', badge: 'failed' },
  timedOut: { text: 'Timed out', badge: 'failed' },
  stopped: { text: 'Stopped', badge: 'failed' },
  fenced: { text: 'Fenced', badge: 'failed' },
};

export const CAPABILITY_LABEL: Record<string, string> = {
  commandStop: 'Command stop',
  mcpSync: 'MCP synchronization',
  boundedFullAuto: 'Bounded full-auto',
  streaming: 'Streaming',
};

/** "2 of 7 prerequisites unmet" (or "All prerequisites met"). */
export function unmetSummary(checks: GatewayCheck[]): string {
  const unmet = checks.filter((c) => !c.met).length;
  return unmet === 0 ? 'All prerequisites met' : `${unmet} of ${checks.length} prerequisites unmet`;
}

/** Whether a route can still be disconnected or revoked (and what is offered). */
export function revocable(p: GatewayPeer): { disconnect: boolean; revoke: boolean } {
  return {
    disconnect: p.status === 'pending' || p.status === 'paired',
    revoke: p.status !== 'revoked',
  };
}
