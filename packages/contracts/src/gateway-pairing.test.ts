import { describe, expect, it } from 'vitest';
import {
  GatewayCapability,
  GatewayCheck,
  GatewayClaim,
  GatewayConnectionObservation,
  GatewayPairingRequest,
  GatewayRevocationRequest,
} from './gateway-pairing.js';

const sha = (c: string) => `sha256:${c.repeat(64)}`;
const claim = {
  challengeId: '00000000-0000-4000-8000-000000000001',
  nonce: 'a'.repeat(43),
  endpoint: 'wss://gw.example.com',
  redirected: false,
  peer: {
    identity: sha('b'),
    identityKind: 'tlsCertificate',
    transport: 'wss',
    protocol: null,
    build: null,
  },
  modes: [{ id: 'default', name: 'Default' }],
  capabilities: [{ capability: 'commandStop', present: false, observedBy: 'notObserved' }],
  observedAt: '2026-12-08T00:00:00.000Z',
};

describe('gateway pairing contracts (ADR-0241)', () => {
  it('pairs by endpoint and secret name only', () => {
    const ok = { endpoint: 'wss://gw.example.com', label: 'Home', credentialSecret: null };
    expect(GatewayPairingRequest.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, credentialSecret: 'raw-token-value' },
      { ...ok, label: '' },
      { ...ok, tenantId: '00000000-0000-4000-8000-000000000001' },
    ])
      expect(GatewayPairingRequest.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('a claim is strict and observes only wss', () => {
    expect(GatewayClaim.safeParse(claim).success).toBe(true);
    for (const bad of [
      { ...claim, nonce: 'short' },
      { ...claim, peer: { ...claim.peer, transport: 'ws' } },
      { ...claim, peer: { ...claim.peer, identity: 'sha256:XYZ' } },
      { ...claim, tenantId: '00000000-0000-4000-8000-000000000001' },
    ])
      expect(GatewayClaim.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('nothing unobserved is present or met', () => {
    expect(
      GatewayCapability.safeParse({
        capability: 'mcpSync',
        present: true,
        observedBy: 'notObserved',
      }).success,
    ).toBe(false);
    expect(
      GatewayCheck.safeParse({
        check: 'brokerMediation',
        met: true,
        observedBy: 'notObserved',
        detail: 'x',
      }).success,
    ).toBe(false);
  });

  it('a connection names its observed identity, and a revocation names its generation', () => {
    const base = {
      peerId: claim.challengeId,
      revision: 1,
      generation: 1,
      installationGeneration: 1,
      observedAt: claim.observedAt,
    };
    expect(
      GatewayConnectionObservation.safeParse({
        ...base,
        outcome: 'connected',
        observedIdentity: null,
      }).success,
    ).toBe(false);
    expect(
      GatewayConnectionObservation.safeParse({
        ...base,
        outcome: 'unreachable',
        observedIdentity: null,
      }).success,
    ).toBe(true);
    expect(GatewayRevocationRequest.safeParse({ kind: 'revoke', reason: 'x' }).success).toBe(false);
  });
});
