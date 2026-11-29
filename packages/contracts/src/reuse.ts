import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { Environment, InterfaceProtocol } from './catalog.js';
import { AssetPathStep, AssetType } from './assets.js';

const Reason = z.string().trim().min(1).max(2000);
/**
 * An operation as listed in the published contract, per protocol (ADR-0044): `METHOD /path`
 * (OpenAPI), `SEND <channel>` / `RECEIVE <channel>` (AsyncAPI), `EVENT <name>` (JSON Schema
 * event). Whether it exists for the interface's protocol is checked against published versions.
 */
export const OperationKey = z
  .string()
  .regex(
    /^(?:(?:GET|PUT|POST|DELETE|OPTIONS|HEAD|PATCH|TRACE) \/\S{0,300}|(?:SEND|RECEIVE) \S{1,300}|EVENT [A-Za-z0-9][A-Za-z0-9._:-]{0,199})$/,
    'must look like "GET /orders/{orderId}", "SEND orders.created" or "EVENT orders.order-created"',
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
    /**
     * `interface:<id>`: granted operations of another application's interface (ADR-0026).
     * `builds:<applicationId>`: the credential's own application reports its builds and
     * deployment outcomes (ADR-0038 decision 4); no access grant is involved.
     */
    audience: z.string().regex(/^(interface|builds):[0-9a-f-]{36}$/),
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
export const EnvironmentConsumers = z
  .object({
    environment: Environment,
    consumerApplicationIds: z.array(Uuid),
    edgeIds: z.array(Uuid),
  })
  .strict()
  .meta({ id: 'EnvironmentConsumers' });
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
/**
 * One comparison of a candidate with a published version that matters (ADR-0066): the latest
 * version, and every distinct version an active registered consumer pins. Consumers are those
 * pinned to exactly this version, with the environment of their dependency.
 */
export const VersionComparison = z
  .object({
    versionId: Uuid,
    semanticVersion: z.string(),
    /** The version's canonical contract digest. */
    digest: z.string(),
    /** The latest published version (what the provider would publish over). */
    latest: z.boolean(),
    /** Never `compatible` unless the candidate was compared with this version. */
    compatibility: z.enum(['compatible', 'potentially_breaking', 'breaking', 'unknown']),
    /**
     * Why there was no comparison: comparison_limit (the bounded comparison budget was used up
     * before this version), not_compared (the candidate itself could not be compared). Null when
     * compared.
     */
    reason: z.enum(['comparison_limit', 'not_compared']).nullable(),
    /** Breaking, unknown and potentially breaking findings (at most 20). */
    findings: z.array(ContractFinding).max(20),
    /** Total findings of every severity. */
    findingCount: z.number().int().min(0),
    consumers: z.array(
      z
        .object({
          consumerApplicationId: Uuid,
          consumerName: z.string(),
          environment: Environment,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'VersionComparison' });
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
    /** Direct consumers grouped by the environment of their dependency (LIF-011). */
    consumersByEnvironment: z.array(EnvironmentConsumers),
    /** Transitive consumers (up to 4 relations away); no migration tasks are created for them. */
    indirectConsumers: z.array(IndirectConsumer),
    /** Never "safe": states that only registered consumers are known. */
    coverageNote: z.string(),
    requiredChecks: z.array(z.string()),
    /**
     * The candidate compared with the latest version and every distinct version an active
     * registered consumer pins (ADR-0066, ADR-0070), latest first. Null on proposals recorded
     * before per-version evidence: those cannot authorise a gated publication.
     */
    versionComparisons: z.array(VersionComparison).nullable(),
    /** Worst outcome across `versionComparisons`; what the publication gate decides on. */
    worstAcrossVersions: z
      .enum(['compatible', 'potentially_breaking', 'breaking', 'unknown'])
      .nullable(),
    /**
     * sha256 of the evidence an approval approves: candidate, baseline, compared versions with
     * their outcomes, and consumer pins. Publication recomputes it (ADR-0070).
     */
    evidenceDigest: z.string().nullable(),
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
    /** `scheduled` decisions: the provider's priority, date and capacity note at that time. */
    providerPriority: z.number().int().nullable(),
    scheduledFor: z.string().nullable(),
    capacityNote: z.string().nullable(),
    /** `consolidated` decisions: the other request. */
    relatedRequestId: Uuid.nullable(),
    createdAt: Timestamp,
  })
  .strict();
/** An open request to the same provider with a similar title and outcome (CAP-012). */
export const PossibleDuplicate = z
  .object({
    id: Uuid,
    title: z.string(),
    state: CapabilityState,
    requesterProjectId: Uuid,
    consumerApplicationId: Uuid,
    /** pg_trgm similarity of title + outcome, 0..1 (≥ 0.45 is listed). */
    similarity: z.number().min(0).max(1),
  })
  .strict()
  .meta({ id: 'PossibleDuplicate' });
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
    /** Provider-side scheduling (CAP-013). */
    providerPriority: z.number().int().min(1).max(4).nullable(),
    scheduledFor: z.string().nullable(),
    capacityNote: z.string().nullable(),
    /** The primary request whose provider task and delivery this request shares (CAP-012). */
    consolidatedIntoId: Uuid.nullable(),
    /** Requests consolidated into this one. */
    consolidatedRequestIds: z.array(Uuid),
    /** Similar open requests to the same provider (on create and on read). */
    possibleDuplicates: z.array(PossibleDuplicate).optional(),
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

/**
 * ADR-0125: hand the open provider question to an eligible teammate. `decisionId` is the question
 * (its clarification decision) and If-Match the request version it was read at, so a handoff never
 * lands on a later question or a changed request.
 */
export const CapabilityQuestionAssign = z
  .object({
    decisionId: Uuid,
    assigneeId: Uuid,
    reason: z.string().trim().min(1).max(500),
  })
  .strict()
  .meta({ id: 'CapabilityQuestionAssign' });

const QuestionPerson = z.object({ userId: Uuid, displayName: z.string() }).strict();
/** One assignment of the question, oldest first. */
export const CapabilityQuestionAssignment = z
  .object({
    id: Uuid,
    kind: z.enum(['handoff', 'recovery']),
    assignee: QuestionPerson,
    from: QuestionPerson,
    assignedBy: QuestionPerson,
    reason: z.string(),
    /** The request version the handoff was bound to. */
    requestVersion: z.number().int().positive(),
    assignedAt: Timestamp,
  })
  .strict();
/**
 * ADR-0125: a capability request's open provider question and who answers it. `assignee` is the
 * one person whose answer the decision endpoint takes; `stranded` says why they cannot answer now
 * (null when they can). `you` is what the caller may do; `eligibleAssignees` lists who it may be
 * handed to (active members who may write the catalog, never the current holder or anyone who
 * made a provider decision on the request), empty when the caller may not hand it off.
 */
export const CapabilityQuestion = z
  .object({
    requestId: Uuid,
    requestVersion: z.number().int().positive(),
    decisionId: Uuid,
    /** Untrusted provider text: show it as text. */
    text: z.string(),
    askedBy: QuestionPerson,
    askedAt: Timestamp,
    requestedBy: QuestionPerson,
    assignee: QuestionPerson,
    stranded: z.enum(['not_a_member', 'suspended', 'invited', 'role_cannot_answer']).nullable(),
    assignments: z.array(CapabilityQuestionAssignment),
    you: z
      .object({ mayAnswer: z.boolean(), mayHandOff: z.boolean(), mayRecover: z.boolean() })
      .strict(),
    eligibleAssignees: z.array(QuestionPerson),
  })
  .strict()
  .meta({ id: 'CapabilityQuestion' });

// ------------------------------------------------------------------ portfolio (CAP-012..015, LIF-008)
const IsoDate = z.iso.date().meta({ example: '2027-03-31' });

export const CapabilityConsolidate = z
  .object({ intoRequestId: Uuid, reason: Reason })
  .strict()
  .meta({ id: 'CapabilityConsolidate' });
export const CapabilitySchedule = z
  .object({
    providerPriority: z.number().int().min(1).max(4),
    scheduledFor: IsoDate.nullable().default(null),
    capacityNote: z.string().trim().min(1).max(2000).nullable().default(null),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'CapabilitySchedule' });
export const CapabilityQueueItem = z
  .object({
    requestId: Uuid,
    title: z.string(),
    state: CapabilityState,
    requesterPriority: z.number().int(),
    providerPriority: z.number().int().nullable(),
    scheduledFor: z.string().nullable(),
    capacityNote: z.string().nullable(),
    createdAt: Timestamp,
    ageDays: z.number().int().nonnegative(),
    /** Distinct consuming applications waiting on this work (the request and those consolidated into it). */
    consumingApplications: z.number().int().nonnegative(),
    consumerApplicationIds: z.array(Uuid),
    consolidatedRequestIds: z.array(Uuid),
    blockedTasks: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'CapabilityQueueItem' });
export const CapabilityQueue = z
  .object({ projectId: Uuid, items: z.array(CapabilityQueueItem) })
  .strict()
  .meta({ id: 'CapabilityQueue' });

export const ReuseCandidateRequest = z
  .object({
    id: Uuid,
    title: z.string(),
    requestedOutcome: z.string(),
    state: CapabilityState,
    providerApplicationId: Uuid,
    consumerApplicationId: Uuid,
  })
  .strict();
export const ReuseCandidateGroup = z
  .object({
    requests: z.array(ReuseCandidateRequest),
    providerApplicationIds: z.array(Uuid),
    consumerApplicationIds: z.array(Uuid),
    /** Lowest pairwise outcome similarity that joined this group. */
    minSimilarity: z.number(),
  })
  .strict()
  .meta({ id: 'ReuseCandidateGroup' });
export const ReuseCandidateList = z
  .object({ threshold: z.number(), groups: z.array(ReuseCandidateGroup) })
  .strict()
  .meta({ id: 'ReuseCandidateList' });
export const ReuseProposalCreate = z
  .object({
    requestIds: z
      .array(Uuid)
      .min(2)
      .max(50)
      .refine((v) => new Set(v).size === v.length, 'must not repeat a request'),
    rationale: z.string().trim().min(1).max(5000),
    proposedOwnerProjectId: Uuid,
  })
  .strict()
  .meta({ id: 'ReuseProposalCreate' });
export const ReuseProposal = z
  .object({
    id: Uuid,
    companyId: Uuid,
    requestIds: z.array(Uuid),
    rationale: z.string(),
    proposedOwnerProjectId: Uuid,
    status: z.enum(['proposed', 'accepted']),
    approvalRequestId: Uuid.nullable(),
    approvalStatus: z.string().nullable(),
    proposedBy: Uuid,
    acceptedAt: Timestamp.nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ReuseProposal' });
export const ReuseProposalList = z
  .object({ items: z.array(ReuseProposal) })
  .strict()
  .meta({ id: 'ReuseProposalList' });

export const InterfaceVersionDeprecate = z
  .object({
    sunsetDate: IsoDate,
    replacementVersionId: Uuid.optional(),
    reason: Reason,
  })
  .strict()
  .meta({ id: 'InterfaceVersionDeprecate' });
export const InterfaceVersionRetire = z
  .object({ reason: Reason })
  .strict()
  .meta({ id: 'InterfaceVersionRetire' });
export const ConsumerMigrationStatus = z.enum([
  'pending',
  'in_progress',
  'migrated',
  'removed',
  'exception',
]);
/** How a consumer migration closed (ADR-0077): onto a replacement pin, or by no longer using the interface. */
export const ConsumerMigrationCompletionView = z
  .object({
    outcome: z.enum(['migrated', 'removed']),
    environment: Environment,
    replacementVersionId: Uuid.nullable(),
    replacementSemanticVersion: z.string().nullable(),
    replacementEdgeId: Uuid.nullable(),
    evidenceId: Uuid,
    evidenceType: z.enum(['consumer_test', 'verification']),
    evidenceOrigin: z.string(),
    evidenceArtifactUri: z.string().nullable(),
    reason: z.string(),
    completedBy: Uuid,
    completedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ConsumerMigrationCompletion' });
export const ConsumerMigration = z
  .object({
    id: Uuid,
    interfaceVersionId: Uuid,
    edgeId: Uuid,
    consumerApplicationId: Uuid,
    consumerName: z.string(),
    owningProjectId: Uuid,
    environment: Environment,
    migrationTaskId: Uuid,
    migrationTaskState: z.string(),
    status: ConsumerMigrationStatus,
    statusReason: z.string().nullable(),
    exceptionApprovalId: Uuid.nullable(),
    migratedAt: Timestamp.nullable(),
    /** Set once the migration closed as migrated or removed (ADR-0077). */
    completion: ConsumerMigrationCompletionView.nullable(),
    version: Version,
  })
  .strict()
  .meta({ id: 'ConsumerMigration' });
/** Progress only: closing a migration needs the completion form (ADR-0077). */
export const ConsumerMigrationUpdate = z
  .object({ status: z.enum(['in_progress']), reason: Reason })
  .strict()
  .meta({ id: 'ConsumerMigrationUpdate' });
const CitedEvidence = {
  /** Environment the evidence was taken in; must be the migration's environment. */
  environment: Environment,
  origin: z.string().trim().min(1).max(200),
  /** Where the run or change can be inspected (CI run, pull request, dashboard). */
  artifactUri: z
    .string()
    .trim()
    .max(500)
    .regex(/^https?:\/\/\S+$/, 'must be an http(s) URL'),
  contentSha256: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .nullable()
    .default(null),
  summary: z.record(z.string(), z.unknown()).default({}),
};
/**
 * Completes one consumer migration and retires its old edge in the same transaction (ADR-0077).
 * The body restates the consumer and environment it is about; the server checks them against the
 * migration, never takes them as authority. `migrated` names the replacement version the consumer
 * now pins in that environment and passing consumer-test evidence; `removed` cites evidence that
 * the consumer no longer uses the interface there.
 */
export const ConsumerMigrationComplete = z
  .discriminatedUnion('outcome', [
    z
      .object({
        outcome: z.literal('migrated'),
        consumerApplicationId: Uuid,
        environment: Environment,
        replacementVersionId: Uuid,
        reason: Reason,
        evidence: z.object({ ...CitedEvidence, result: z.enum(['passed', 'failed']) }).strict(),
      })
      .strict(),
    z
      .object({
        outcome: z.literal('removed'),
        consumerApplicationId: Uuid,
        environment: Environment,
        reason: Reason,
        evidence: z.object(CitedEvidence).strict(),
      })
      .strict(),
  ])
  .meta({ id: 'ConsumerMigrationComplete' });
export const VersionDeprecation = z
  .object({
    interfaceVersionId: Uuid,
    interfaceId: Uuid,
    semanticVersion: z.string(),
    lifecycle: z.enum(['active', 'deprecated', 'retired']),
    deprecatedAt: Timestamp.nullable(),
    sunsetDate: z.string().nullable(),
    replacementVersionId: Uuid.nullable(),
    retiredAt: Timestamp.nullable(),
    lifecycleVersion: Version,
    migrations: z.array(ConsumerMigration),
    /** Consumers that still depend on this version (not migrated); retirement needs none, or an exception. */
    unmigratedConsumerApplicationIds: z.array(Uuid),
  })
  .strict()
  .meta({ id: 'VersionDeprecation' });

export const MigrationPlanItem = z
  .object({
    consumerApplicationId: Uuid,
    consumerName: z.string(),
    owningProjectId: Uuid,
    owningProjectName: z.string(),
    environment: z.string(),
    repositories: z.array(
      z.object({ id: Uuid, sourceUri: z.string(), defaultBranch: z.string().nullable() }).strict(),
    ),
    migrationTask: z.object({ id: Uuid, title: z.string(), state: z.string() }).strict().nullable(),
    requiredContractTests: z.array(z.string()),
    /** From the migration task: pending, in_progress, migrated, cancelled; not_required without one. */
    status: z.enum(['pending', 'in_progress', 'migrated', 'cancelled', 'not_required']),
    /** Unaccepted dependencies that keep the migration task from becoming ready. */
    waitingOn: z.array(z.object({ id: Uuid, title: z.string(), state: z.string() }).strict()),
  })
  .strict()
  .meta({ id: 'MigrationPlanItem' });
export const MigrationPlan = z
  .object({
    proposalId: Uuid,
    proposalStatus: z.string(),
    proposedBy: Uuid,
    approvedBy: Uuid.nullable(),
    approvedAt: Timestamp.nullable(),
    approvalReason: z.string().nullable(),
    items: z.array(MigrationPlanItem),
    /** Change proposal version (If-Match for approve-plan). */
    version: Version,
  })
  .strict()
  .meta({ id: 'MigrationPlan' });
export const MigrationPlanApprove = z
  .object({ reason: Reason })
  .strict()
  .meta({ id: 'MigrationPlanApprove' });

// ------------------------------------------------------------------ change simulation (LIF-011)
/** A candidate contract to assess without recording anything (LIF-011). */
export const ChangeSimulationRequest = z
  .object({
    contract: z.record(z.string(), z.unknown()),
    semanticVersion: z
      .string()
      .regex(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/)
      .optional(),
  })
  .strict()
  .meta({ id: 'ChangeSimulationRequest' });
/** An access grant whose operations the candidate changes or removes. */
export const AffectedGrant = z
  .object({
    grantId: Uuid,
    consumerApplicationId: Uuid,
    environment: Environment,
    status: z.enum(['requested', 'approved']),
    operations: z.array(z.string()),
    /** The granted operations with breaking, unknown or potentially breaking findings. */
    affectedOperations: z.array(z.string()),
    expiresAt: Timestamp.nullable(),
  })
  .strict();
/** An open capability request the candidate bears on. */
export const AffectedCapabilityRequest = z
  .object({
    requestId: Uuid,
    title: z.string(),
    state: CapabilityState,
    consumerApplicationId: Uuid,
    /**
     * open_request: open work asked of this interface's application; delivered_on_interface:
     * delivered on a version of this interface and awaiting consumer verification, which a new
     * version would invalidate.
     */
    reason: z.enum(['open_request', 'delivered_on_interface']),
  })
  .strict();

/**
 * The impact report a change proposal would carry, computed and returned without writing
 * anything: no proposal, no migration tasks, no artifact, no audit event.
 */
export const ChangeSimulation = z
  .object({
    interfaceId: Uuid,
    applicationId: Uuid,
    protocol: InterfaceProtocol,
    baselineVersionId: Uuid,
    baselineSemanticVersion: z.string(),
    candidateSemanticVersion: z.string().nullable(),
    candidateDigest: z.string(),
    compatibility: z.enum(['compatible', 'potentially_breaking', 'breaking', 'unknown']),
    findings: z.array(ContractFinding),
    rulesVersion: z.string(),
    /** As on a proposal; migrationTaskId is always null (nothing is created). */
    knownConsumers: z.array(KnownConsumer),
    consumersByEnvironment: z.array(EnvironmentConsumers),
    indirectConsumers: z.array(IndirectConsumer),
    affectedGrants: z.array(AffectedGrant),
    affectedCapabilityRequests: z.array(AffectedCapabilityRequest),
    coverageNote: z.string(),
    requiredChecks: z.array(z.string()),
    /**
     * Whether publishing this candidate would need an approved change proposal (SAD §13.3): the
     * worst outcome across every version that matters is breaking or unknown (ADR-0070).
     */
    requiresApprovedProposal: z.boolean(),
    /**
     * The candidate compared with the latest version and with every distinct version an active
     * registered consumer pins (ADR-0066), latest first; bounded, the rest reported unknown.
     */
    versionComparisons: z.array(VersionComparison),
    /** The worst outcome across `versionComparisons` (breaking > unknown > potentially > compatible). */
    worstAcrossVersions: z.enum(['compatible', 'potentially_breaking', 'breaking', 'unknown']),
  })
  .strict()
  .meta({ id: 'ChangeSimulation' });
