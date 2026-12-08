import { describe, expect, it } from 'vitest';
import { GatewayPeerState, type GatewayCheck, type GatewayPeer } from '@aicos/contracts';
import { GATEWAY_STATE, explainGateway, revocable, unmetSummary } from './gateways';

const peer = (o: Partial<GatewayPeer>) =>
  ({ status: 'paired', state: 'paired', ...o }) as GatewayPeer;

describe('gateway route words (ADR-0241)', () => {
  it('names every state distinctly, and only a revoked route is final', () => {
    const states = GatewayPeerState.options;
    expect(new Set(states.map((s) => GATEWAY_STATE[s].text)).size).toBe(states.length);
    for (const s of states) expect(explainGateway(peer({ state: s }))).not.toBe('');
    // Unreachable, identity changed, credentials required and unqualified are distinct words.
    expect(
      ['unreachable', 'identityChanged', 'credentialsRequired', 'paired'].map(
        (s) => GATEWAY_STATE[s as GatewayPeer['state']].text,
      ),
    ).toEqual(['Unreachable', 'Identity changed', 'Credentials required', 'Paired']);
    expect(revocable(peer({ status: 'revoked' }))).toEqual({ disconnect: false, revoke: false });
    expect(revocable(peer({ status: 'disconnected' }))).toEqual({
      disconnect: false,
      revoke: true,
    });
    expect(revocable(peer({ status: 'paired' }))).toEqual({ disconnect: true, revoke: true });
  });

  it('summarizes unmet prerequisites', () => {
    const c = (met: boolean) => ({ met }) as GatewayCheck;
    expect(unmetSummary([c(true), c(false), c(false)])).toBe('2 of 3 prerequisites unmet');
    expect(unmetSummary([c(true)])).toBe('All prerequisites met');
  });
});
