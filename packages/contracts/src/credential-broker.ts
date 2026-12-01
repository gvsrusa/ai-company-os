import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * ADR-0207: the credential broker for scoped REST reads of hosted runs, individually delegated
 * connector credentials (R8) and service-owned AI employees (4a).
 */
const CredentialReference = z.string().regex(/^(env|vault):[A-Z][A-Z0-9_]{2,63}$/);

/** `POST /v1/agent-runs/{runId}/brokered-calls`: what the hosted worker asks the broker to read. */
export const BrokeredCallRequest = z
  .object({
    connectionId: Uuid,
    method: z.string().regex(/^[A-Z]{1,10}$/),
    path: z.string().min(1).max(500),
    query: z.record(z.string(), z.string()).optional(),
    /** The run's tool call this read belongs to; its effect must already be authorized. */
    toolSeq: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'BrokeredCallRequest' });

const CredentialSource = z.enum(['shared', 'delegated', 'none']);
const SponsorKind = z.enum(['run_initiator', 'mandate_sponsor', 'service_owner']);

/** The response of a performed brokered read. The credential is never part of it. */
export const BrokeredCallResult = z
  .object({
    receiptId: Uuid,
    status: z.number().int(),
    contentType: z.string().nullable(),
    truncated: z.boolean(),
    body: z.string(),
    responseSha256: z.string(),
    credentialPath: z.literal('broker'),
    credentialSource: CredentialSource,
    sponsorId: Uuid.nullable(),
    sponsorKind: SponsorKind.nullable(),
    downstreamIdentity: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'BrokeredCallResult' });

export const BrokerReceipt = z
  .object({
    id: Uuid,
    runId: Uuid,
    connectionId: Uuid,
    toolSeq: z.number().int(),
    operation: z.literal('http.read'),
    method: z.string(),
    destinationHost: z.string(),
    path: z.string(),
    outcome: z.enum(['performed', 'failed', 'denied']),
    statusCode: z.number().int().nullable(),
    denialCode: z.string().nullable(),
    detail: z.string().nullable(),
    credentialPath: z.enum(['broker', 'private_host']),
    credentialSource: CredentialSource,
    delegationId: Uuid.nullable(),
    sponsorId: Uuid.nullable(),
    sponsorKind: SponsorKind.nullable(),
    downstreamIdentity: z.string().nullable(),
    responseSha256: z.string().nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'BrokerReceipt' });
export const BrokerReceiptList = z
  .object({ items: z.array(BrokerReceipt) })
  .strict()
  .meta({ id: 'BrokerReceiptList' });

export const CredentialCoverage = z
  .object({
    operations: z.array(
      z
        .object({
          operation: z.string(),
          scope: z.string(),
          credentialPath: z.enum(['broker', 'api', 'hosted_worker', 'private_host']),
          cutOffByPlatform: z.boolean(),
        })
        .strict(),
    ),
    connections: z.array(
      z
        .object({
          connectionId: Uuid,
          provider: z.string(),
          alias: z.string().nullable(),
          status: z.string(),
          delegationRequired: z.boolean(),
          brokered: z.boolean(),
          activeDelegations: z.number().int(),
        })
        .strict(),
    ),
    privatePools: z.array(
      z
        .object({
          poolId: Uuid,
          name: z.string(),
          status: z.string(),
          credentials: z.literal('customer_managed'),
          cutOffByPlatform: z.literal(false),
          note: z.string(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'CredentialCoverage' });

export const ConnectionDelegationPolicyUpdate = z
  .object({ delegationRequired: z.boolean() })
  .strict()
  .meta({ id: 'ConnectionDelegationPolicyUpdate' });
export const ConnectionDelegationPolicy = z
  .object({
    connectionId: Uuid,
    companyId: Uuid,
    delegationRequired: z.boolean(),
    version: Version,
  })
  .strict()
  .meta({ id: 'ConnectionDelegationPolicy' });

export const ConnectionDelegationCreate = z
  .object({
    credentialRef: CredentialReference,
    /** How the downstream service knows this person (recorded on every brokered receipt). */
    accountLabel: z.string().trim().min(1).max(200).nullable().optional(),
  })
  .strict()
  .meta({ id: 'ConnectionDelegationCreate' });
export const ConnectionDelegation = z
  .object({
    id: Uuid,
    connectionId: Uuid,
    companyId: Uuid,
    userId: Uuid,
    credentialRef: CredentialReference,
    accountLabel: z.string().nullable(),
    status: z.enum(['active', 'revoked']),
    revokedBy: Uuid.nullable(),
    revokedAt: Timestamp.nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ConnectionDelegation' });
export const ConnectionDelegationList = z
  .object({ delegationRequired: z.boolean(), items: z.array(ConnectionDelegation) })
  .strict()
  .meta({ id: 'ConnectionDelegationList' });

export const AgentServiceOwnerUpdate = z
  .object({ serviceOwnerId: Uuid.nullable() })
  .strict()
  .meta({ id: 'AgentServiceOwnerUpdate' });
export const AgentServiceOwner = z
  .object({
    agentId: Uuid,
    companyId: Uuid,
    serviceOwned: z.boolean(),
    serviceOwnerId: Uuid.nullable(),
    agentStatus: z.string(),
    version: Version,
  })
  .strict()
  .meta({ id: 'AgentServiceOwner' });
