import { z } from 'zod';
import {
  CONNECTION_ALIAS,
  CONNECTION_PROVIDERS,
  CONNECTION_STATUSES,
  DB_QUERY_MAX_LENGTH,
  EVENT_TYPE_NAME,
  MCP_TOOL_NAME,
  PATH_GLOB,
  SECRET_REFERENCE,
} from '@aicos/domain';
import { DisplayName, Timestamp, Uuid, Version } from './common.js';
import { Environment, Repository } from './catalog.js';
import { CommitSha } from './releases.js';
import { AgentRun, Task } from './runtime.js';
import { VersionComparison } from './reuse.js';
import { DesignImplReview } from './design-system.js';

/**
 * `env:NAME` or `vault:NAME` secret reference (ADR-0028, ADR-0047); the value never enters API
 * responses, and only the secret store's ciphertext enters the database (SEC-003).
 */
export const SecretRef = z
  .string()
  .regex(
    SECRET_REFERENCE,
    'must be a secret reference like env:GITHUB_TOKEN or vault:GITHUB_TOKEN',
  );

/** Kind-specific connection configuration, validated per provider (INT-001). */
export const GithubConnectionConfig = z.object({}).strict().meta({ id: 'GithubConnectionConfig' });
const HttpsOrLocalUrl = z
  .string()
  .max(500)
  .refine(
    (v) => {
      try {
        const u = new URL(v);
        return (
          (u.protocol === 'https:' || u.protocol === 'http:') &&
          !u.username &&
          !u.password &&
          !u.search &&
          !u.hash
        );
      } catch {
        return false;
      }
    },
    { message: 'must be an http(s) URL without credentials, query or fragment' },
  );
export const HttpConnectionConfig = z
  .object({
    /** https, or http to a private/loopback service an owner allowed (allowPrivateNetwork). */
    baseUrl: HttpsOrLocalUrl,
    /** Path globs below the base URL: `*` one segment, a trailing `**` the rest. */
    allowedPaths: z
      .array(z.string().regex(PATH_GLOB, 'must be an absolute path glob like /v1/orders/*'))
      .min(1)
      .max(50),
  })
  .strict()
  .meta({ id: 'HttpConnectionConfig' });
export const McpConnectionConfig = z
  .object({ endpointUrl: HttpsOrLocalUrl })
  .strict()
  .meta({ id: 'McpConnectionConfig' });
export const PostgresConnectionConfig = z
  .object({})
  .strict()
  .meta({ id: 'PostgresConnectionConfig' });
export const CONNECTION_CONFIG = {
  github: GithubConnectionConfig,
  http: HttpConnectionConfig,
  mcp: McpConnectionConfig,
  postgres: PostgresConnectionConfig,
} as const;
export const ConnectionAlias = z
  .string()
  .regex(
    CONNECTION_ALIAS,
    'must be 2-31 chars: lowercase letters, digits, hyphen; starting with a letter',
  );

export const ConnectionCreate = z
  .object({
    /** Default `github` (the M4 contract). */
    provider: z.enum(CONNECTION_PROVIDERS).default('github'),
    displayName: DisplayName,
    /** Names the connection in agent tool ids (`http:<alias>`, `mcp:<alias>:<tool>`). Required except for GitHub. */
    alias: ConnectionAlias.optional(),
    /** GitHub token, Postgres connection string, or bearer token for http/mcp (optional there). */
    credentialRef: SecretRef.optional(),
    webhookSecretRef: SecretRef.nullable().default(null),
    config: z.record(z.string(), z.unknown()).default({}),
    /** Reach private/loopback addresses (owners only; also needs the deployment flag). */
    allowPrivateNetwork: z.boolean().default(false),
  })
  .strict()
  .superRefine((v, ctx) => {
    const r = CONNECTION_CONFIG[v.provider].safeParse(v.config);
    if (!r.success)
      for (const i of r.error.issues)
        ctx.addIssue({
          code: 'custom',
          path: ['config', ...i.path.map(String)],
          message: i.message,
        });
    if (v.provider !== 'github' && !v.alias)
      ctx.addIssue({ code: 'custom', path: ['alias'], message: `required for ${v.provider}` });
    if ((v.provider === 'github' || v.provider === 'postgres') && !v.credentialRef)
      ctx.addIssue({
        code: 'custom',
        path: ['credentialRef'],
        message: `required for ${v.provider}`,
      });
    if (v.provider !== 'github' && v.webhookSecretRef)
      ctx.addIssue({ code: 'custom', path: ['webhookSecretRef'], message: 'only for github' });
    if (v.provider === 'github' && v.allowPrivateNetwork)
      ctx.addIssue({ code: 'custom', path: ['allowPrivateNetwork'], message: 'not for github' });
  })
  .meta({ id: 'ConnectionCreate' });
export const DiscoveredTool = z
  .object({ name: z.string(), description: z.string(), readOnly: z.boolean() })
  .strict()
  .meta({ id: 'DiscoveredTool' });
export const Connection = z
  .object({
    id: Uuid,
    companyId: Uuid,
    provider: z.enum(CONNECTION_PROVIDERS),
    alias: z.string().nullable(),
    displayName: z.string(),
    credentialRef: z.string().nullable(),
    webhookSecretRef: z.string().nullable(),
    config: z.record(z.string(), z.unknown()),
    allowPrivateNetwork: z.boolean(),
    status: z.enum(CONNECTION_STATUSES),
    accountLogin: z.string().nullable(),
    capabilities: z.array(z.string()),
    /** MCP tools found on the last successful verify, with the read-only marks admins set. */
    tools: z.array(DiscoveredTool),
    lastVerifiedAt: Timestamp.nullable(),
    lastError: z.string().nullable(),
    revokedAt: Timestamp.nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Connection' });
/** Which discovered MCP tools are read-only (risk `read`); every other tool is `high`. */
export const ConnectionToolPolicy = z
  .object({ readOnlyTools: z.array(z.string().regex(MCP_TOOL_NAME)).max(100) })
  .strict()
  .meta({ id: 'ConnectionToolPolicy' });
export const ConnectionQuery = z
  .object({ query: z.string().trim().min(1).max(DB_QUERY_MAX_LENGTH) })
  .strict()
  .meta({ id: 'ConnectionQuery' });
export const ConnectionQueryResult = z
  .object({
    columns: z.array(z.string()),
    rows: z.array(z.array(z.unknown())),
    truncated: z.boolean(),
    rowCap: z.number().int(),
  })
  .strict()
  .meta({ id: 'ConnectionQueryResult' });
export const DataExportRequest = z
  .object({
    query: z.string().trim().min(1).max(DB_QUERY_MAX_LENGTH),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict()
  .meta({ id: 'DataExportRequest' });
/** Approval targets of the integration actions (ADR-0033 registry, ADR-0036). */
export const DataExportTarget = z
  .object({
    connectionId: Uuid,
    alias: z.string(),
    query: z.string().min(1).max(DB_QUERY_MAX_LENGTH),
    queryDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict();
export const HttpWriteTarget = z
  .object({
    connectionId: Uuid,
    alias: z.string(),
    method: z.enum(['POST', 'PUT', 'PATCH', 'DELETE']),
    path: z.string().min(1).max(500),
    query: z.record(z.string(), z.string()).optional(),
    body: z.unknown().optional(),
    url: z.string(),
  })
  .strict();
export const McpCallTarget = z
  .object({
    connectionId: Uuid,
    alias: z.string(),
    tool: z.string().regex(MCP_TOOL_NAME),
    arguments: z.record(z.string(), z.unknown()),
  })
  .strict();

export const EventSubscriptionCreate = z
  .object({
    name: DisplayName.max(100),
    eventTypes: z
      .array(z.string().regex(EVENT_TYPE_NAME, 'must be an event name like ConnectionCreated'))
      .min(1)
      .max(50)
      .refine((v) => new Set(v).size === v.length, { message: 'event types must be distinct' }),
    /** https, or a loopback URL where the deployment allows it (tests, local development). */
    targetUrl: HttpsOrLocalUrl,
    /** HMAC signing secret, in this organization's namespace. */
    secretRef: SecretRef,
  })
  .strict()
  .meta({ id: 'EventSubscriptionCreate' });
export const EventSubscription = z
  .object({
    id: Uuid,
    companyId: Uuid,
    name: z.string(),
    eventTypes: z.array(z.string()),
    targetUrl: z.string(),
    secretRef: z.string(),
    status: z.enum(['active', 'revoked']),
    deliveries: z
      .object({
        delivered: z.number().int(),
        failed: z.number().int(),
        deadLettered: z.number().int(),
      })
      .strict(),
    version: Version,
    createdAt: Timestamp,
    revokedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'EventSubscription' });
export const EventSubscriptionList = z
  .object({ items: z.array(EventSubscription) })
  .strict()
  .meta({ id: 'EventSubscriptionList' });
export const EventDelivery = z
  .object({
    id: Uuid,
    eventId: Uuid,
    eventType: z.string(),
    /** 1 for the original delivery; each redelivery a person requests starts the next round. */
    round: z.number().int().positive(),
    attempt: z.number().int(),
    outcome: z.enum(['delivered', 'failed', 'dead_lettered']),
    responseStatus: z.number().int().nullable(),
    error: z.string().nullable(),
    durationMs: z.number().int(),
    attemptedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'EventDelivery' });
export const EventDeliveryList = z
  .object({ items: z.array(EventDelivery) })
  .strict()
  .meta({ id: 'EventDeliveryList' });
/** Deliver a dead-lettered event to this subscription again: a new round of up to 8 attempts. */
export const EventRedeliveryCreate = z
  .object({ eventId: Uuid })
  .strict()
  .meta({ id: 'EventRedeliveryCreate' });
export const EventRedelivery = z
  .object({
    id: Uuid,
    subscriptionId: Uuid,
    eventId: Uuid,
    round: z.number().int().min(2),
    requestedBy: Uuid,
    requestedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'EventRedelivery' });
export const ConnectionList = z
  .object({ items: z.array(Connection) })
  .strict()
  .meta({ id: 'ConnectionList' });
/** GitHub repositories are verified through a connection; local git repositories need none. */
export const RepositoryVerify = z
  .object({ connectionId: Uuid.optional() })
  .strict()
  .meta({ id: 'RepositoryVerify' });

/**
 * CI status of a pull request head (ADR-0071). `incomplete`: the last read did not cover every
 * check run and observed no failure, so it cannot establish green.
 */
export const ChecksStatus = z.enum([
  'unknown',
  'pending',
  'success',
  'failure',
  'neutral',
  'incomplete',
]);
/** How much of the head's check runs the last read covered (null while never read). */
export const ChecksCompleteness = z.enum(['complete', 'truncated', 'unavailable']);

export const CheckRun = z
  .object({
    /** GitHub's check-run id (null for reads recorded before ADR-0071). */
    id: z.string().nullable(),
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    url: z.string().nullable(),
    /** The GitHub App that produced the run (ADR-0079; absent or null on earlier reads). */
    app: z.object({ id: z.string(), slug: z.string().nullable() }).strict().nullable().optional(),
    startedAt: z.string().nullable().optional(),
    completedAt: z.string().nullable().optional(),
  })
  .strict();
export const PullRequest = z
  .object({
    id: Uuid,
    repositoryId: Uuid,
    taskId: Uuid,
    runId: Uuid,
    number: z.number().int(),
    url: z.string(),
    headBranch: z.string(),
    headSha: z.string(),
    baseBranch: z.string(),
    baseSha: z.string(),
    state: z.enum(['open', 'closed', 'merged']),
    checksStatus: ChecksStatus,
    checks: z.array(CheckRun),
    /** The commit the checks were read for; compare with `headSha` before trusting them. */
    checksHeadSha: z.string().nullable(),
    checksCompleteness: ChecksCompleteness.nullable(),
    /** The number of check runs GitHub reported for that commit, when it reported one. */
    checksTotal: z.number().int().nullable(),
    /** When GitHub was last read. Older observations are shown as such, never as current. */
    observedAt: Timestamp,
    needsRefresh: z.boolean(),
    /** The commit the merge produced, once a merge was observed. */
    mergeCommitSha: z.string().nullable(),
    /** A replacement opened by a rework run continues this pull request of the task (ADR-0074). */
    continuesPullRequestId: Uuid.nullable(),
    /**
     * Digest of the head and the last CI read (status, coverage and check runs; not the time of
     * the read), ADR-0080. An acceptance names it to say which observation the reviewer saw.
     */
    checksObservationSha256: z.string(),
  })
  .strict()
  .meta({ id: 'PullRequest' });

export const EvidenceItem = z
  .object({
    id: Uuid,
    subjectType: z.string(),
    subjectId: Uuid,
    evidenceType: z.string(),
    origin: z.string(),
    artifactUri: z.string().nullable(),
    contentSha256: z.string().nullable(),
    summary: z.record(z.string(), z.unknown()),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'EvidenceItem' });

export const DesignBriefCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    problem: z.string().trim().min(1).max(5000),
    audience: z.string().trim().min(1).max(2000),
    journeys: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    /** Share of differing pixels above which an implementation needs design re-review (DES-006). */
    deviationThreshold: z.number().min(0).max(1).default(0.15),
  })
  .strict()
  .meta({ id: 'DesignBriefCreate' });
export const DesignBrief = z
  .object({
    id: Uuid,
    projectId: Uuid,
    title: z.string(),
    problem: z.string(),
    audience: z.string(),
    journeys: z.array(z.string()),
    acceptanceCriteria: z.array(z.string()),
    status: z.enum(['exploring', 'approved']),
    approvedConceptId: Uuid.nullable(),
    /** The project's adopted design system version when the brief was created (DES-005). */
    designSystemVersionId: Uuid.nullable(),
    deviationThreshold: z.number(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignBrief' });
export const DesignBriefList = z
  .object({ items: z.array(DesignBrief) })
  .strict()
  .meta({ id: 'DesignBriefList' });

export const DesignConceptSubmit = z
  .object({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(5000),
    html: z.string().min(20).max(200_000),
  })
  .strict()
  .meta({ id: 'DesignConceptSubmit' });
export const A11yViolation = z
  .object({
    id: z.string(),
    impact: z.string().nullable(),
    help: z.string(),
    nodes: z.number().int(),
  })
  .strict();
export const DesignRender = z
  .object({
    viewport: z.enum(['desktop', 'narrow']),
    width: z.number().int(),
    height: z.number().int(),
    screenshotArtifactId: Uuid,
    a11yCritical: z.number().int(),
    a11ySerious: z.number().int(),
    a11yViolations: z.array(A11yViolation),
    renderer: z.string(),
    /** Design system version whose tokens were injected, if any (DES-005). */
    designSystemVersionId: Uuid.nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignRender' });
export const DesignConcept = z
  .object({
    id: Uuid,
    briefId: Uuid,
    title: z.string(),
    rationale: z.string(),
    prototypeArtifactId: Uuid,
    authorType: z.enum(['human', 'agent']),
    authorId: Uuid,
    runId: Uuid.nullable(),
    renderStatus: z.enum(['pending', 'rendered', 'failed']),
    renders: z.array(DesignRender),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignConcept' });
export const DesignReviewCreate = z
  .object({
    conceptId: Uuid,
    decision: z.enum(['approved', 'changes_requested']),
    notes: z.string().trim().min(1).max(5000),
  })
  .strict()
  .meta({ id: 'DesignReviewCreate' });
export const DesignReview = z
  .object({
    id: Uuid,
    conceptId: Uuid,
    reviewerId: Uuid,
    decision: z.enum(['approved', 'changes_requested']),
    notes: z.string(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignReview' });
export const DesignBriefDetail = z
  .object({
    brief: DesignBrief,
    concepts: z.array(DesignConcept),
    reviews: z.array(DesignReview),
    implReviews: z.array(DesignImplReview),
    /** Pull requests of tasks that implement this brief (DES-008), for implementation review. */
    pullRequests: z.array(
      z
        .object({
          id: Uuid,
          number: z.number().int(),
          url: z.string(),
          state: z.string(),
          taskId: Uuid,
          taskTitle: z.string(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'DesignBriefDetail' });

/** Everything that backs a task's outcome, from authoritative sources (WORK-004, LIF-003, DES-008). */
export const TaskEvidence = z
  .object({
    task: Task,
    repository: Repository.nullable(),
    designBrief: DesignBrief.nullable(),
    approvedConcept: DesignConcept.nullable(),
    runs: z.array(AgentRun),
    pullRequests: z.array(PullRequest),
    evidence: z.array(EvidenceItem),
  })
  .strict()
  .meta({ id: 'TaskEvidence' });

// ------------------------------------------------------------------ pull request impact checks
/** Run an impact check of a pull request's contracts at the head the caller saw (ADR-0060). */
export const PullRequestImpactCheckCreate = z
  .object({ expectedHeadSha: CommitSha })
  .strict()
  .meta({ id: 'PullRequestImpactCheckCreate' });

const ImpactCompatibility = z.enum(['compatible', 'potentially_breaking', 'breaking', 'unknown']);

/** A registered consumer of a checked interface (direct dependency edges only). */
const ImpactConsumer = z
  .object({
    consumerApplicationId: Uuid,
    consumerName: z.string(),
    environment: Environment,
    /** The interface version the consumer's dependency names. */
    semanticVersion: z.string(),
  })
  .strict();

/** The outcome for one registered interface of the pull request's application. */
export const PullRequestImpactInterface = z
  .object({
    interfaceId: Uuid,
    interfaceName: z.string(),
    sourcePath: z.string(),
    /**
     * The published version compared with (or, when the spec could not be compared, the latest
     * published when checked); null when none is published.
     */
    baselineVersionId: Uuid.nullable(),
    baselineSemanticVersion: z.string().nullable(),
    baselineDigest: z.string().nullable(),
    /** Canonical digest of the spec read at the head; null when it could not be read or parsed. */
    candidateDigest: z.string().nullable(),
    /** Git blob id of the spec file at the head, when it was read. */
    blobSha: z.string().nullable(),
    /** Never `compatible` unless the spec was read, parsed, validated and compared. */
    compatibility: ImpactCompatibility,
    /**
     * Why the outcome is unknown without a comparison: missing (no file at that path in the
     * head, e.g. deleted), too_large (over 1 MB), unreadable (the provider refused), unparseable
     * (not JSON), invalid (not a valid contract of the interface's protocol), no_baseline
     * (nothing published to compare with). Null when compared.
     */
    reason: z
      .enum(['missing', 'too_large', 'unreadable', 'unparseable', 'invalid', 'no_baseline'])
      .nullable(),
    /** Breaking, unknown and potentially breaking findings (at most 50). */
    findings: z.array(
      z
        .object({
          severity: z.string(),
          rule: z.string(),
          location: z.string(),
          message: z.string(),
        })
        .strict(),
    ),
    /** Total findings of every severity the comparison produced. */
    findingCount: z.number().int().min(0),
    /** Registered direct consumers (whether or not the change affects them). */
    consumers: z.array(ImpactConsumer),
    /** Consumers reached through other assets (count only; listed on a change simulation). */
    indirectConsumerCount: z.number().int().min(0),
    /**
     * The candidate compared with the latest version and every distinct version an active
     * registered consumer pins (ADR-0066), latest first. `compatibility` above is the worst of
     * these. Null on a check recorded before per-version results existed (it is stale).
     */
    versions: z.array(VersionComparison).nullable(),
  })
  .strict()
  .meta({ id: 'PullRequestImpactInterface' });

/** A stored per-version result row of a check (`version_results`, migration 0052). */
export const ImpactVersionResult = VersionComparison.extend({ interfaceId: Uuid })
  .strict()
  .meta({ id: 'ImpactVersionResult' });

/** Why a recorded check no longer describes the pull request as it is now. */
export const ImpactCheckStaleReason = z.enum([
  /** The pull request head is no longer the commit the specs were read at. */
  'head_changed',
  /** An interface has a newer published version than the one compared with. */
  'baseline_changed',
  /** Interfaces with a source in this repository were added or removed since. */
  'interfaces_changed',
  /** A registered consumer of a checked interface was added, retired or changed (ADR-0063). */
  'consumers_changed',
  /** The versions consumers pin (or a pinned version's digest) changed since (ADR-0066). */
  'versions_changed',
  /** Recorded before per-version results: only the latest version was compared (ADR-0066). */
  'versions_not_checked',
]);

export const PullRequestImpactCheck = z
  .object({
    id: Uuid,
    pullRequestId: Uuid,
    applicationId: Uuid,
    /** The head commit the specs were read at. */
    headSha: z.string(),
    /** complete: every interface compared; partial: some are unknown; no_interfaces: nothing to check. */
    status: z.enum(['complete', 'partial', 'no_interfaces']),
    /** The worst outcome (breaking > unknown > potentially_breaking > compatible); null with no interfaces. */
    compatibility: ImpactCompatibility.nullable(),
    interfaces: z.array(PullRequestImpactInterface),
    /**
     * Environments of registered consumers pinned to a version whose outcome is not compatible
     * (every consumer's, for an interface that could not be compared).
     */
    environments: z.array(Environment),
    coverageNote: z.string(),
    requestedBy: Uuid,
    createdAt: Timestamp,
    /** Computed when read: whether the result still describes the pull request and catalog. */
    stale: z.boolean(),
    staleReasons: z.array(ImpactCheckStaleReason),
  })
  .strict()
  .meta({ id: 'PullRequestImpactCheck' });

/** The latest impact check of a pull request, or null when none was run. */
export const PullRequestImpactCheckLatest = z
  .object({
    pullRequestId: Uuid,
    /** The pull request head as last observed. */
    headSha: z.string(),
    check: PullRequestImpactCheck.nullable(),
  })
  .strict()
  .meta({ id: 'PullRequestImpactCheckLatest' });
