import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0241 (Cowork slice 12c): a remote OpenClaw gateway route on one enrolled private
 * installation. An owner or admin approves a normalized `wss://` endpoint and receives a
 * five-minute, single-use pairing text (shown once; only the nonce's digest is stored). The
 * installation connects outbound itself, observes the peer's TLS identity and claims the
 * challenge with its own credential; the claim pins the route's next revision. A disconnect or
 * revocation advances the route's generation and fences everything pinned to the old one. Live
 * remote use is not qualified: every mode test is recorded as `refused` with its checks.
 */

const Sha256 = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const NoControl = (s: string) => !/\p{Cc}/u.test(s);
const Count = z.number().int().min(1);

/** A normalized `wss://` endpoint (the API normalizes and refuses anything else). */
export const GatewayEndpoint = z
  .string()
  .min(7)
  .max(512)
  .regex(/^wss:\/\//, 'must be a wss:// URL')
  .meta({ id: 'GatewayEndpoint' });

/** `POST …/installations/{installationId}/gateways` (owner/admin). */
export const GatewayPairingRequest = z
  .object({
    endpoint: z.string().min(1).max(512),
    label: z.string().trim().min(1).max(80).refine(NoControl, 'no control characters'),
    /** A company secret the gateway's credential is pinned to (name, never a value). */
    credentialSecret: z
      .string()
      .regex(/^[A-Z][A-Z0-9_]{2,63}$/)
      .nullable(),
  })
  .strict()
  .meta({ id: 'GatewayPairingRequest' });

export const GatewayCredentialReference = z
  .object({ secretId: Uuid, secretName: z.string(), version: Count })
  .strict()
  .meta({ id: 'GatewayCredentialReference' });

export const GatewayMode = z
  .object({ id: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/), name: z.string().min(1).max(100) })
  .strict()
  .meta({ id: 'GatewayMode' });

export const GatewayCapability = z
  .object({
    capability: z.enum(['commandStop', 'mcpSync', 'boundedFullAuto', 'streaming']),
    present: z.boolean(),
    observedBy: z.enum(['peer', 'notObserved']),
  })
  .strict()
  .refine((c) => !(c.observedBy === 'notObserved' && c.present), 'nothing unobserved is present')
  .meta({ id: 'GatewayCapability' });

export const GATEWAY_CHECKS = [
  'installationActive',
  'installationOnline',
  'routeCurrent',
  'peerIdentityConfirmed',
  'credentialsCurrent',
  'liveTransportQualified',
  'brokerMediation',
] as const;

export const GatewayCheck = z
  .object({
    check: z.enum(GATEWAY_CHECKS),
    met: z.boolean(),
    observedBy: z.enum(['platform', 'customerHost', 'notObserved']),
    detail: z.string().min(1).max(300),
  })
  .strict()
  .refine((c) => !(c.observedBy === 'notObserved' && c.met), 'nothing unobserved counts as met')
  .meta({ id: 'GatewayCheck' });

export const GatewayPeerStatus = z
  .enum(['pending', 'paired', 'disconnected', 'revoked'])
  .meta({ id: 'GatewayPeerStatus' });

/** What an operator may conclude now. */
export const GatewayPeerState = z
  .enum([
    'awaitingClaim',
    'challengeExpired',
    'paired',
    'installationOffline',
    'unreachable',
    'credentialsRequired',
    'identityChanged',
    'installationRevoked',
    'disconnected',
    'revoked',
  ])
  .meta({ id: 'GatewayPeerState' });

export const GatewayFence = z
  .enum([
    'unknown',
    'revoked',
    'pool_revoked',
    'installation_revoked',
    'installation_generation_stale',
    'generation_stale',
    'not_paired',
    'repaired',
    'identity_changed',
  ])
  .meta({ id: 'GatewayFence' });

/** The pinned peer tuple of the route's current revision. */
export const GatewayPinnedPeer = z
  .object({
    revision: Count,
    peerIdentity: Sha256,
    identityKind: z.enum(['tlsCertificate', 'tlsPublicKey']),
    transport: z.literal('wss'),
    protocol: z.string().nullable(),
    build: z.string().nullable(),
    endpoint: GatewayEndpoint,
    challengeDigest: Sha256,
    installationGeneration: Count,
    generation: Count,
    credentialReferences: z.array(GatewayCredentialReference).max(2),
    capabilities: z.array(GatewayCapability).max(8),
    observedAt: Timestamp,
    claimedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayPinnedPeer' });

export const GatewayOpenChallenge = z
  .object({
    challengeId: Uuid,
    challengeDigest: Sha256,
    installationGeneration: Count,
    generation: Count,
    createdAt: Timestamp,
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayOpenChallenge' });

export const GatewayConnectionReport = z
  .object({
    outcome: z.enum([
      'connected',
      'unreachable',
      'identityChanged',
      'credentialsRequired',
      'fenced',
    ]),
    fenceReason: GatewayFence.nullable(),
    observedIdentity: Sha256.nullable(),
    revision: z.number().int().min(0),
    generation: Count,
    observedAt: Timestamp,
    receivedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayConnectionReport' });

export const GatewayModeQualification = z
  .object({
    mode: z.string(),
    name: z.string(),
    certified: z.literal(false),
    eligibleNow: z.literal(false),
    missing: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'GatewayModeQualification' });

export const GatewayModeTest = z
  .object({
    id: Uuid,
    revision: Count,
    generation: Count,
    installationGeneration: Count,
    mode: z.string(),
    autonomy: z.enum(['supervised', 'fullAuto']),
    outcome: z.enum(['refused', 'passed', 'failed', 'timedOut', 'stopped', 'fenced']),
    code: z.string(),
    reason: z.string(),
    checks: z.array(GatewayCheck),
    requestedBy: Uuid,
    requestedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayModeTest' });

export const GatewayRevocationReceipt = z
  .object({
    kind: z.enum(['disconnect', 'revoke']),
    revision: z.number().int().min(0),
    generation: Count,
    reason: z.string(),
    revokedBy: Uuid,
    revokedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayRevocationReceipt' });

export const GatewayPeer = z
  .object({
    id: Uuid,
    poolId: Uuid,
    installationId: Uuid,
    endpoint: GatewayEndpoint,
    label: z.string(),
    status: GatewayPeerStatus,
    state: GatewayPeerState,
    revision: z.number().int().min(0),
    generation: Count,
    fence: GatewayFence.nullable(),
    pinned: GatewayPinnedPeer.nullable(),
    openChallenge: GatewayOpenChallenge.nullable(),
    connection: GatewayConnectionReport.nullable(),
    modes: z.array(GatewayModeQualification),
    checks: z.array(GatewayCheck),
    canTest: z.boolean(),
    tests: z.array(GatewayModeTest).max(10),
    revocations: z.array(GatewayRevocationReceipt).max(10),
    createdBy: Uuid,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayPeer' });

/** `GET …/installations/{installationId}/gateways` (owner/admin). */
export const InstallationGateways = z
  .object({
    poolId: Uuid,
    installationId: Uuid,
    checkedAt: Timestamp,
    installationGeneration: Count,
    installationActive: z.boolean(),
    online: z.boolean(),
    liveUse: z.object({ enabled: z.literal(false), reason: z.string() }).strict(),
    transport: z.literal('wss'),
    peers: z.array(GatewayPeer).max(50),
  })
  .strict()
  .meta({ id: 'InstallationGateways' });

/** The pairing answer: the pairing text (with the nonce) appears here exactly once. */
export const GatewayPairingIssued = z
  .object({
    peerId: Uuid,
    challengeId: Uuid,
    endpoint: GatewayEndpoint,
    pairingText: z.string().regex(/^aicos-gateway-pair\/v1 /),
    challengeDigest: Sha256,
    installationGeneration: Count,
    generation: Count,
    expiresAt: Timestamp,
    route: GatewayPeer,
  })
  .strict()
  .meta({ id: 'GatewayPairingIssued' });

/** `POST …/gateways/{peerId}/tests` (owner/admin, optional Idempotency-Key). */
export const GatewayModeTestRequest = z
  .object({
    mode: z.string().regex(/^[A-Za-z0-9._:-]{1,64}$/),
    autonomy: z.enum(['supervised', 'fullAuto']),
    revision: Count,
    generation: Count,
  })
  .strict()
  .meta({ id: 'GatewayModeTestRequest' });

/** `POST …/gateways/{peerId}/revocation` (owner/admin). */
export const GatewayRevocationRequest = z
  .object({
    kind: z.enum(['disconnect', 'revoke']),
    reason: z.string().trim().min(1).max(500).refine(NoControl, 'no control characters'),
    expectedGeneration: Count,
  })
  .strict()
  .meta({ id: 'GatewayRevocationRequest' });

export const GatewayRevocation = GatewayRevocationReceipt.extend({
  peerId: Uuid,
  outcome: z.enum(['recorded', 'alreadyRevoked']),
}).meta({ id: 'GatewayRevocation' });

/** `POST /v1/worker-pools/installations/{installationId}/gateway-claims` (installation). */
export const GatewayClaim = z
  .object({
    challengeId: Uuid,
    nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    endpoint: z.string().min(1).max(512),
    redirected: z.boolean(),
    peer: z
      .object({
        identity: Sha256,
        identityKind: z.enum(['tlsCertificate', 'tlsPublicKey']),
        transport: z.literal('wss'),
        protocol: z.string().min(1).max(100).refine(NoControl).nullable(),
        build: z.string().min(1).max(100).refine(NoControl).nullable(),
      })
      .strict(),
    modes: z.array(GatewayMode).max(16),
    capabilities: z.array(GatewayCapability).max(8),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'GatewayClaim' });

export const GatewayClaimed = z
  .object({
    outcome: z.literal('claimed'),
    peerId: Uuid,
    revision: Count,
    generation: Count,
    installationGeneration: Count,
  })
  .strict()
  .meta({ id: 'GatewayClaimed' });

/** `GET /v1/worker-pools/installations/{installationId}/gateways` (installation). */
export const GatewayWorkerRoutes = z
  .object({
    routes: z
      .array(
        z
          .object({
            peerId: Uuid,
            endpoint: GatewayEndpoint,
            revision: Count,
            generation: Count,
            installationGeneration: Count,
            peerIdentity: Sha256,
            identityKind: z.enum(['tlsCertificate', 'tlsPublicKey']),
          })
          .strict(),
      )
      .max(50),
  })
  .strict()
  .meta({ id: 'GatewayWorkerRoutes' });

/** `POST /v1/worker-pools/installations/{installationId}/gateway-connections` (installation). */
export const GatewayConnectionObservation = z
  .object({
    peerId: Uuid,
    revision: Count,
    generation: Count,
    installationGeneration: Count,
    outcome: z.enum(['connected', 'unreachable', 'credentialsRequired']),
    observedIdentity: Sha256.nullable(),
    observedAt: Timestamp,
  })
  .strict()
  .refine((o) => o.outcome !== 'connected' || o.observedIdentity !== null, {
    message: 'a connection names the identity it observed',
    path: ['observedIdentity'],
  })
  .meta({ id: 'GatewayConnectionObservation' });

export const GatewayConnectionRecorded = z
  .object({
    peerId: Uuid,
    outcome: z.enum(['recorded', 'fenced']),
    reason: GatewayFence.nullable(),
  })
  .strict()
  .meta({ id: 'GatewayConnectionRecorded' });

export type GatewayPeer = z.infer<typeof GatewayPeer>;
export type GatewayPeerState = z.infer<typeof GatewayPeerState>;
export type GatewayCheck = z.infer<typeof GatewayCheck>;
export type GatewayModeTest = z.infer<typeof GatewayModeTest>;
export type InstallationGateways = z.infer<typeof InstallationGateways>;
export type GatewayPairingIssued = z.infer<typeof GatewayPairingIssued>;
export type GatewayPairingRequest = z.infer<typeof GatewayPairingRequest>;
export type GatewayRevocation = z.infer<typeof GatewayRevocation>;
