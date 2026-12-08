import request from 'supertest';
import type { RustTestApi } from './native-api.js';

/**
 * ADR-0241 (Cowork 12c): an installation's side of gateway pairing through the real HTTPS
 * endpoints. The test stands in for the private worker's TLS observation by naming the peer
 * certificate digest it "observed"; nothing connects to a gateway (no gateway runs in tests).
 */
export function gatewayWorker(api: RustTestApi) {
  const auth = <T extends request.Test>(r: T, bearer: string | null) =>
    bearer === null ? r : r.set('Authorization', `Bearer ${bearer}`);
  const claim = (bearer: string | null, installationId: string, body: Record<string, unknown>) =>
    auth(
      request(api.server)
        .post(`/v1/worker-pools/installations/${installationId}/gateway-claims`)
        .send(body),
      bearer,
    );
  const routes = (bearer: string | null, installationId: string) =>
    auth(
      request(api.server).get(`/v1/worker-pools/installations/${installationId}/gateways`),
      bearer,
    );
  const connection = (
    bearer: string | null,
    installationId: string,
    body: Record<string, unknown>,
  ) =>
    auth(
      request(api.server)
        .post(`/v1/worker-pools/installations/${installationId}/gateway-connections`)
        .send({ observedAt: new Date().toISOString(), ...body }),
      bearer,
    );
  return { claim, routes, connection };
}

/** The fields of a pairing text `aicos-gateway-pair/v1 {installation} {challenge} {endpoint} {nonce}`. */
export function parsePairing(text: string) {
  const [tag, installation, challenge, endpoint, nonce] = text.split(' ');
  return { tag, installation, challenge, endpoint, nonce };
}

/** A claim body for a pairing text, as the private worker would send it after observing `identity`. */
export function claimBody(
  pairingText: string,
  identity: string,
  o: Record<string, unknown> = {},
): Record<string, unknown> {
  const p = parsePairing(pairingText);
  return {
    challengeId: p.challenge,
    nonce: p.nonce,
    endpoint: p.endpoint,
    redirected: false,
    peer: {
      identity,
      identityKind: 'tlsCertificate',
      transport: 'wss',
      protocol: null,
      build: null,
    },
    modes: [{ id: 'default', name: 'Default' }],
    capabilities: [{ capability: 'commandStop', present: false, observedBy: 'notObserved' }],
    observedAt: new Date().toISOString(),
    ...o,
  };
}
