import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { Environment } from './catalog.js';
import { AssetPathStep, AssetType } from './assets.js';

const Reason = z.string().trim().min(1).max(2000);
/** `METHOD /path` as listed in the published contract's operations. */
const OperationKey = z
  .string()
  .regex(
    /^(GET|PUT|POST|DELETE|OPTIONS|HEAD|PATCH|TRACE) \/\S{0,300}$/,
    'must look like "GET /orders/{orderId}"',
  );

// ------------------------------------------------------------------ access grants (LIF-007, INT-010)
export const AccessGrantRequest = z
  .object({
    consumerApplicationId: Uuid,
    interfaceId: Uuid,
    environment: Environment,
    operations: z.array(OperationKey).min(1).max(100),
    justification: Reason,
  })
  .strict()
  .meta({ id: 'AccessGrantRequest' });
export const AccessGrantDecision = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    reason: Reason,
    expiresInDays: z.number().int().min(1).max(365).default(90),
  })
  .strict()
  .meta({ id: 'AccessGrantDecision' });
export const AccessGrant = z
  .object({
    id: Uuid,
    consumerApplicationId: Uuid,
    providerApplicationId: Uuid,
    interfaceId: Uuid,
    environment: Environment,
    operations: z.array(z.string()),
    justification: z.string(),
    status: z.enum(['requested', 'approved', 'rejected', 'revoked']),
    requestedBy: Uuid,
    decidedBy: Uuid.nullable(),
    decidedAt: Timestamp.nullable(),
    decisionReason: z.string().nullable(),
    expiresAt: Timestamp.nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AccessGrant' });
export const AccessGrantList = z
  .object({ items: z.array(AccessGrant) })
  .strict()
  .meta({ id: 'AccessGrantList' });

export const ServiceCredentialCreate = z
  .object({ environment: Environment })
  .strict()
  .meta({ id: 'ServiceCredentialCreate' });
/** The client secret is returned once and stored only as a hash. */
export const ServiceCredentialIssued = z
  .object({
    id: Uuid,
    applicationId: Uuid,
    clientId: z.string(),
    clientSecret: z.string(),
    environment: Environment,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ServiceCredentialIssued' });
export const ServiceCredential = z
  .object({
    id: Uuid,
    applicationId: Uuid,
    clientId: z.string(),
    environment: Environment,
    createdAt: Timestamp,
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ServiceCredential' });
export const ServiceCredentialList = z
  .object({ items: z.array(ServiceCredential) })
  .strict()
  .meta({ id: 'ServiceCredentialList' });
export const ServiceTokenRequest = z
  .object({
    grant_type: z.literal('client_credentials'),
    client_id: z.string().regex(/^svc_[A-Za-z0-9_-]{16,64}$/),
    client_secret: z.string().min(20).max(200),
    audience: z.string().regex(/^interface:[0-9a-f-]{36}$/),
    scope: z.string().max(4000).optional(),
  })
  .strict()
  .meta({ id: 'ServiceTokenRequest' });
export const ServiceToken = z
  .object({
    access_token: z.string(),
    token_type: z.literal('Bearer'),
    expires_in: z.number().int(),
    scope: z.string(),
  })
  .strict()
  .meta({ id: 'ServiceToken' });

// ------------------------------------------------------------------ change proposals (LIF-006)
export const ContractFinding = z
  .object({ severity: z.string(), rule: z.string(), location: z.string(), message: z.string() })
  .strict();
export const KnownConsumer = z
  .object({
    edgeId: Uuid,
    consumerApplicationId: Uuid,
    consumerName: z.string(),
    owningProjectId: Uuid,
    semanticVersion: z.string(),
    environment: z.string(),
    provenance: z.string(),
    migrationTaskId: Uuid.nullable(),
  })
  .strict();
/**
 * A consumer reached through other assets (KNW-007, LIF-011): an application that consumes an
 * interface of an affected application, or an asset whose data derives from an affected one.
 */
export const IndirectConsumer = z
  .object({
    assetType: AssetType,
    assetId: Uuid,
    name: z.string(),
    /** consumes/derives_from relations between the changed interface and this asset. */
    depth: z.number().int().min(1),
    /** The relations that lead from the changed interface to this asset, in order. */
    path: z.array(AssetPathStep),
  })
  .strict()
  .meta({ id: 'IndirectConsumer' });
export const ChangeProposalCreate = z
  .object({
    semanticVersion: z
      .string()
      .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/),
    contract: z.record(z.string(), z.unknown()),
  })
  .strict()
  .meta({ id: 'ChangeProposalCreate' });
export const ChangeProposalDecision = z
  .object({ decision: z.enum(['approved', 'rejected']), reason: Reason })
  .strict()
  .meta({ id: 'ChangeProposalDecision' });
export const ChangeProposal = z
  .object({
    id: Uuid,
    interfaceId: Uuid,
    applicationId: Uuid,
    baselineVersionId: Uuid,
    baselineSemanticVersion: z.string(),
    candidateSemanticVersion: z.string(),
    candidateDigest: z.string(),
    compatibility: z.enum(['compatible', 'potentially_breaking', 'breaking', 'unknown']),
    findings: z.array(ContractFinding),
    rulesVersion: z.string(),
    knownConsumers: z.array(KnownConsumer),
    /** Transitive consumers (up to 4 relations away); no migration tasks are created for them. */
    indirectConsumers: z.array(IndirectConsumer),
    /** Never "safe": states that only registered consumers are known. */
    coverageNote: z.string(),
    requiredChecks: z.array(z.string()),
    status: z.enum(['pending_review', 'approved', 'rejected', 'superseded', 'published']),
    proposedBy: Uuid,
    decidedBy: Uuid.nullable(),
    decisionReason: z.string().nullable(),
    publishedVersionId: Uuid.nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ChangeProposal' });
export const ChangeProposalList = z
  .object({ items: z.array(ChangeProposal) })
  .strict()
  .meta({ id: 'ChangeProposalList' });

// ------------------------------------------------------------------ capability requests (CAP-001..011)
export const CapabilityState = z.enum([
  'draft',
  'submitted',
  'triage',
  'needs_clarification',
  'accepted',
  'rejected',
  'provider_in_progress',
  'provider_review',
  'published',
  'consumer_integration',
  'verified_closed',
  'cancelled',
  'expired',
]);
export const CapabilityRequestCreate = z
  .object({
    requesterProjectId: Uuid,
    consumerApplicationId: Uuid,
    providerApplicationId: Uuid,
    title: z.string().trim().min(1).max(300),
    requestedOutcome: z.string().trim().min(1).max(5000),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    /** Contract versions the requester inspected before concluding the capability is missing (CAP-001). */
    inspectedVersionIds: z.array(Uuid).max(20).default([]),
    gapEvidence: z.string().trim().min(1).max(2000),
    targetEnvironment: Environment,
    dataClassification: z.enum(['public', 'internal', 'confidential', 'restricted']),
    priority: z.number().int().min(1).max(4).default(3),
    blockedTaskIds: z.array(Uuid).max(20).default([]),
  })
  .strict()
  .meta({ id: 'CapabilityRequestCreate' });
export const CapabilityAction = z
  .object({
    action: z.enum([
      'triage',
      'accept',
      'reject',
      'clarify',
      'clarified',
      'alternative',
      'start',
      'submit_review',
      'rework',
      'cancel',
    ]),
    reason: Reason,
    alternativeVersionId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'CapabilityAction' });
export const ProviderDelivery = z
  .object({
    interfaceVersionId: Uuid,
    providerEvidenceIds: z.array(Uuid).min(1).max(20),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'ProviderDelivery' });
export const ConsumerVerification = z
  .object({
    result: z.enum(['passed', 'failed']),
    reason: Reason,
    /** What was actually run, e.g. contract test output digest or CI URL. */
    evidence: z
      .object({
        origin: z.string().trim().min(1).max(200),
        artifactUri: z.string().max(500).nullable().default(null),
        contentSha256: z
          .string()
          .regex(/^sha256:[0-9a-f]{64}$/)
          .nullable()
          .default(null),
        summary: z.record(z.string(), z.unknown()).default({}),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'ConsumerVerification' });
export const Escalation = z.object({ reason: Reason }).strict().meta({ id: 'Escalation' });
export const CapabilityDecisionItem = z
  .object({
    id: Uuid,
    kind: z.string(),
    actorId: Uuid,
    reason: z.string(),
    fromState: z.string(),
    toState: z.string(),
    evidenceId: Uuid.nullable(),
    createdAt: Timestamp,
  })
  .strict();
export const CapabilityRequest = z
  .object({
    id: Uuid,
    requesterProjectId: Uuid,
    consumerApplicationId: Uuid,
    providerApplicationId: Uuid,
    providerProjectId: Uuid,
    title: z.string(),
    requestedOutcome: z.string(),
    acceptanceCriteria: z.array(z.string()),
    inspectedVersionIds: z.array(Uuid),
    gapEvidence: z.string(),
    targetEnvironment: Environment,
    dataClassification: z.string(),
    priority: z.number().int(),
    state: CapabilityState,
    providerTaskId: Uuid.nullable(),
    deliveredVersionId: Uuid.nullable(),
    alternativeVersionId: Uuid.nullable(),
    escalatedAt: Timestamp.nullable(),
    requestedBy: Uuid,
    blockedTasks: z.array(z.object({ id: Uuid, title: z.string(), state: z.string() }).strict()),
    decisions: z.array(CapabilityDecisionItem),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CapabilityRequest' });
export const CapabilityRequestList = z
  .object({ items: z.array(CapabilityRequest) })
  .strict()
  .meta({ id: 'CapabilityRequestList' });
