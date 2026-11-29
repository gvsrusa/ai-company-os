import { z } from 'zod';
import {
  AUTHORITATIVE_SOURCE_TYPES,
  KNOWLEDGE_AUTHOR_TYPES,
  KNOWLEDGE_BODY_MAX_BYTES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_SCOPE_TYPES,
  KNOWLEDGE_SOURCE_TYPES,
  KNOWLEDGE_STATUSES,
  RUN_STATES,
} from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { Classification } from './catalog.js';
import { RunEventPlace } from './runtime.js';

/** KNW-008: authoritative fact, human decision, derived summary, agent inference. */
export const KnowledgeKind = z.enum(KNOWLEDGE_KINDS);
export const KnowledgeSourceType = z.enum(KNOWLEDGE_SOURCE_TYPES);
export const KnowledgeStatus = z.enum(KNOWLEDGE_STATUSES);
export const KnowledgeScopeType = z.enum(KNOWLEDGE_SCOPE_TYPES);
export const KnowledgeAuthorType = z.enum(KNOWLEDGE_AUTHOR_TYPES);

const utf8 = new TextEncoder();
const Body = z
  .string()
  .trim()
  .min(1)
  .refine((s) => utf8.encode(s).length <= KNOWLEDGE_BODY_MAX_BYTES, {
    message: 'must be at most 50 KB',
  });
const Title = z.string().trim().min(1).max(300);
const SourceUri = z.url({ protocol: /^https?$/ }).max(2000);
const SourceRevision = z.string().trim().min(1).max(200);

const factNeedsSource = (v: {
  kind?: string | undefined;
  sourceType?: string | undefined;
  sourceUri?: string | null | undefined;
}) =>
  v.kind !== 'fact' ||
  !!v.sourceUri ||
  (AUTHORITATIVE_SOURCE_TYPES as readonly string[]).includes(v.sourceType ?? '');
const FACT_MESSAGE = {
  message:
    'A fact needs a source URI or an authoritative source (document, repository or API spec).',
  path: ['sourceUri'],
};

/**
 * A person records knowledge. The author is always the caller (`human`); agents and services
 * never write through this endpoint.
 */
export const KnowledgeCreate = z
  .object({
    scopeType: KnowledgeScopeType.default('company'),
    /** The project, agent or application the item is about; omitted for company scope. */
    scopeId: Uuid.optional(),
    kind: KnowledgeKind,
    title: Title,
    body: Body,
    sourceType: KnowledgeSourceType.default('human'),
    sourceUri: SourceUri.nullable().default(null),
    sourceRevision: SourceRevision.nullable().default(null),
    /** When the source was read. Defaults to now; never in the future. */
    capturedAt: Timestamp.optional(),
    /** After this instant the item is shown as expired. */
    validUntil: Timestamp.nullable().default(null),
    classification: Classification.default('internal'),
  })
  .strict()
  .refine(factNeedsSource, FACT_MESSAGE)
  .refine((v) => v.scopeType === 'company' || v.scopeId !== undefined, {
    message: 'scopeId is required for project, agent and application scope',
    path: ['scopeId'],
  })
  .meta({ id: 'KnowledgeCreate' });

/**
 * Editing creates a new version (a new item id) that supersedes this one. Fields left out are
 * carried over, provenance included; changing any source field re-captures it now unless
 * `capturedAt` is given.
 */
export const KnowledgeUpdate = z
  .object({
    kind: KnowledgeKind.optional(),
    title: Title.optional(),
    body: Body.optional(),
    sourceType: KnowledgeSourceType.optional(),
    sourceUri: SourceUri.nullable().optional(),
    sourceRevision: SourceRevision.nullable().optional(),
    capturedAt: Timestamp.optional(),
    validUntil: Timestamp.nullable().optional(),
    classification: Classification.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .meta({ id: 'KnowledgeUpdate' });

export const KnowledgeInvalidate = z
  .object({ reason: z.string().trim().min(1).max(1000) })
  .strict()
  .meta({ id: 'KnowledgeInvalidate' });

export const KnowledgeProvenance = z
  .object({
    sourceType: KnowledgeSourceType,
    sourceUri: z.string().nullable(),
    sourceRevision: z.string().nullable(),
    capturedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'KnowledgeProvenance' });
export const KnowledgeFreshness = z
  .object({
    status: KnowledgeStatus,
    /** Whole days since capture. */
    ageDays: z.number().int().nonnegative(),
    validUntil: Timestamp.nullable(),
    /** validUntil has passed: shown as expired whatever the status. */
    isExpired: z.boolean(),
  })
  .strict()
  .meta({ id: 'KnowledgeFreshness' });

const ItemFields = {
  id: Uuid,
  companyId: Uuid,
  scopeType: KnowledgeScopeType,
  scopeId: Uuid,
  kind: KnowledgeKind,
  title: z.string(),
  classification: Classification,
  authorType: KnowledgeAuthorType,
  authorId: Uuid,
  provenance: KnowledgeProvenance,
  freshness: KnowledgeFreshness,
  version: Version,
  createdAt: Timestamp,
};

export const KnowledgeItem = z
  .object({
    ...ItemFields,
    body: z.string(),
    /** The newer version that replaced this one. */
    supersededBy: Uuid.nullable(),
    /** The older version this one replaced. */
    supersedes: Uuid.nullable(),
    invalidation: z.object({ reason: z.string(), by: Uuid, at: Timestamp }).strict().nullable(),
    /** What automatic ingestion recorded this item from (KNW-005); null when a person wrote it. */
    origin: z
      .object({ type: z.enum(['task', 'interface_version']), id: Uuid })
      .strict()
      .nullable(),
    /** Evidence records this item summarizes. */
    evidenceIds: z.array(Uuid),
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'KnowledgeItem' });

export const KnowledgeSearchQuery = z
  .object({
    q: z.string().trim().min(2).max(200).optional(),
    scopeType: KnowledgeScopeType.optional(),
    scopeId: Uuid.optional(),
    kind: KnowledgeKind.optional(),
    /** Default: current and stale items. */
    status: KnowledgeStatus.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict();

export const KnowledgeHit = z
  .object({
    ...ItemFields,
    /** The first 300 characters of the body. */
    excerpt: z.string(),
    /** Full-text relevance; 0 when listing without a query. */
    rank: z.number().nonnegative(),
  })
  .strict()
  .meta({ id: 'KnowledgeHit' });
export const KnowledgeSearchResult = z
  .object({ items: z.array(KnowledgeHit), truncated: z.boolean() })
  .strict()
  .meta({ id: 'KnowledgeSearchResult' });

/**
 * ADR-0124: whether a failed acceptance summary can be rebuilt from the acceptance's immutable
 * records. `rebuildable`: the exact acceptance transition and its receipt are recorded and no
 * summary of that acceptance exists; `rebuilt`: one exists (`summaryId`; null only when it is not
 * visible to the caller); `not_reconstructable`: the records a faithful summary needs are
 * missing. `missing` says, in words, what the summary leaves out (rebuildable, rebuilt) or which
 * records are missing (not_reconstructable).
 */
export const KnowledgeSummaryRecovery = z
  .object({
    state: z.enum(['rebuildable', 'rebuilt', 'not_reconstructable']),
    taskId: Uuid,
    transitionId: Uuid.nullable(),
    acceptedAt: Timestamp.nullable(),
    summaryId: Uuid.nullable(),
    missing: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'KnowledgeSummaryRecovery' });
export type KnowledgeSummaryRecovery = z.infer<typeof KnowledgeSummaryRecovery>;

/** Automatic ingestion that failed; the operation that triggered it still succeeded (KNW-005). */
export const KnowledgeIngestFailure = z
  .object({
    id: Uuid,
    companyId: Uuid,
    subjectType: z.enum(['task', 'interface_version', 'pull_request']),
    subjectId: Uuid,
    /** PostgreSQL SQLSTATE when the database refused the item. */
    errorCode: z.string().nullable(),
    error: z.string(),
    actorId: Uuid,
    correlationId: Uuid,
    at: Timestamp,
    /** ADR-0124: for a task's acceptance summary, whether it can be rebuilt; null otherwise. */
    recovery: KnowledgeSummaryRecovery.nullable(),
  })
  .strict()
  .meta({ id: 'KnowledgeIngestFailure' });

/**
 * ADR-0124: the outcome of `POST /v1/knowledge/ingest-failures/{id}/rebuild`. `rebuilt`: this
 * request wrote the summary; `already_present`: a summary of that acceptance already existed
 * (a retry, or a concurrent rebuild), and nothing was written. The failure record is kept.
 */
export const KnowledgeSummaryRebuildResult = z
  .object({
    failureId: Uuid,
    outcome: z.enum(['rebuilt', 'already_present']),
    recovery: KnowledgeSummaryRecovery,
  })
  .strict()
  .meta({ id: 'KnowledgeSummaryRebuildResult' });
export const KnowledgeIngestFailureQuery = z
  .object({ limit: z.coerce.number().int().min(1).max(100).default(50) })
  .strict();
export const KnowledgeIngestFailureList = z
  .object({ items: z.array(KnowledgeIngestFailure), truncated: z.boolean() })
  .strict()
  .meta({ id: 'KnowledgeIngestFailureList' });

// ------------------------------------------------------------------ ADR-0160: receipts
/**
 * A receipt establishes that a `knowledge_search` call returned an item version to a run. It
 * does not establish that the model read, used or relied on it.
 */
export const KNOWLEDGE_RECEIPTS_PAGE_MAX = 100;
/** Most knowledge_search calls of one run the run view lists. */
export const RUN_KNOWLEDGE_CALLS_MAX = 200;
export const KnowledgeReceiptsQuery = z
  .object({
    /** Opaque continuation from a previous page's `next`. */
    cursor: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(KNOWLEDGE_RECEIPTS_PAGE_MAX).default(50),
  })
  .strict();

/** The version's freshness when the call retrieved it (only current or stale are returned). */
export const KnowledgeFreshnessAtRetrieval = z
  .object({
    status: z.enum(['current', 'stale']),
    ageDays: z.number().int().min(0),
    expired: z.boolean(),
  })
  .strict()
  .meta({ id: 'KnowledgeFreshnessAtRetrieval' });

/**
 * One successful knowledge_search call of the run. `recorded`: false for a call that succeeded
 * before receipts were recorded (what it returned is unavailable); `received`: the receipts of
 * the call the reader can see (0 for a recorded call that returned nothing), null when not
 * recorded.
 */
export const RunKnowledgeCall = z
  .object({
    eventSeq: z.number().int().min(0),
    place: RunEventPlace,
    at: Timestamp,
    recorded: z.boolean(),
    received: z.number().int().min(0).nullable(),
  })
  .strict()
  .meta({ id: 'RunKnowledgeCall' });

export const RunKnowledgeReceipt = z
  .object({
    eventSeq: z.number().int().min(0),
    /** 1-based position in the call's result. */
    position: z.number().int().min(1).max(10),
    receivedAt: Timestamp,
    atRetrieval: KnowledgeFreshnessAtRetrieval,
    item: z
      .object({
        id: Uuid,
        kind: KnowledgeKind,
        title: z.string(),
        classification: Classification,
        /** The version's status now. */
        status: KnowledgeStatus,
        supersededBy: Uuid.nullable(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'RunKnowledgeReceipt' });

/** `GET /v1/agent-runs/{runId}/knowledge-received`: receipts in call order, paged. */
export const RunKnowledgeReceived = z
  .object({
    runId: Uuid,
    companyId: Uuid,
    calls: z.array(RunKnowledgeCall),
    callsTruncated: z.boolean(),
    /** Receipts the reader can see, over all pages. */
    total: z.number().int().min(0),
    items: z.array(RunKnowledgeReceipt),
    next: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'RunKnowledgeReceived' });

/** One run that received an item version, with how often and when. */
export const KnowledgeVersionRun = z
  .object({
    runId: Uuid,
    taskId: Uuid,
    taskTitle: z.string(),
    agentId: Uuid,
    agentName: z.string(),
    state: z.enum(RUN_STATES),
    /** Receipts of this version in the run (one per call that returned it). */
    receipts: z.number().int().min(1),
    firstReceivedAt: Timestamp,
    lastReceivedAt: Timestamp,
    lastEventSeq: z.number().int().min(0),
    /** Freshness at the latest retrieval. */
    atRetrieval: KnowledgeFreshnessAtRetrieval,
  })
  .strict()
  .meta({ id: 'KnowledgeVersionRun' });

/**
 * `GET /v1/knowledge/{knowledgeId}/receipts`: the runs that received exactly this version,
 * latest first. `unrecordedSearches`: the company's successful knowledge_search calls recorded
 * before receipts existed (whether they returned this version is unavailable).
 */
export const KnowledgeVersionReceipts = z
  .object({
    knowledgeId: Uuid,
    total: z.number().int().min(0),
    items: z.array(KnowledgeVersionRun),
    next: z.string().nullable(),
    unrecordedSearches: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'KnowledgeVersionReceipts' });
