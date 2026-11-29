import { z } from 'zod';
import {
  AUTHORITATIVE_SOURCE_TYPES,
  KNOWLEDGE_AUTHOR_TYPES,
  KNOWLEDGE_BODY_MAX_BYTES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_SCOPE_TYPES,
  KNOWLEDGE_SOURCE_TYPES,
  KNOWLEDGE_STATUSES,
} from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { Classification } from './catalog.js';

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
