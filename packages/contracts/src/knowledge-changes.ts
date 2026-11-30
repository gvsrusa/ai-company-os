import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { Classification } from './catalog.js';
import { KnowledgeFreshnessAtRetrieval, KnowledgeKind, KnowledgeStatus } from './knowledge.js';
import { KnowledgeCorrectionKey, RunEventPlace } from './runtime.js';

/**
 * ADR-0166: "Knowledge changed since this run" on a task's selected review run. Derived from
 * the run's committed knowledge receipts (ADR-0160): each item version a knowledge_search call
 * returned to the run that has since been superseded or invalidated, once per version, with
 * every retrieval of it. Only versions whose whole successor lineage the reader may read are
 * included in any row or count. A receipt says what the tool returned, not that the model relied
 * on it; the notice never changes the task or a review decision.
 */
export const RUN_KNOWLEDGE_CHANGES_MAX = 50;
/** Retrievals of one version listed (the count covers all of them). */
export const RUN_KNOWLEDGE_RETRIEVALS_MAX = 20;

const Ref = z
  .object({ id: Uuid, title: z.string(), status: KnowledgeStatus, createdAt: Timestamp })
  .strict();

/** How a version was corrected: replaced by a successor, or invalidated (ADR-0166, ADR-0173). */
export const KnowledgeCorrection = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('superseded'),
      /** When the replacing version was written. */
      at: Timestamp,
      /** The version that directly replaced it. */
      successor: Ref,
      /** The lineage's latest version now (the successor itself when nothing followed). */
      current: Ref,
    })
    .strict(),
  z
    .object({
      kind: z.literal('invalidated'),
      at: Timestamp.nullable(),
      /** The person's stated reason (untrusted text). */
      reason: z.string().nullable(),
    })
    .strict(),
]);

export const RunKnowledgeChange = z
  .object({
    /** The exact version the run was given. */
    version: z
      .object({
        id: Uuid,
        kind: KnowledgeKind,
        title: z.string(),
        classification: Classification,
        status: z.enum(['superseded', 'invalidated']),
      })
      .strict(),
    correction: KnowledgeCorrection,
    /** Receipts of this version in the run (one per call that returned it). */
    receipts: z.number().int().min(1),
    firstReceivedAt: Timestamp,
    lastReceivedAt: Timestamp,
    /** Freshness at the latest retrieval. */
    atRetrieval: KnowledgeFreshnessAtRetrieval,
    retrievals: z.array(
      z
        .object({
          eventSeq: z.number().int().min(0),
          position: z.number().int().min(1).max(10),
          receivedAt: Timestamp,
          /** The call's place in the run inspector. */
          place: RunEventPlace,
        })
        .strict(),
    ),
    retrievalsTruncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'RunKnowledgeChange' });

/** `GET /v1/agent-runs/{runId}/knowledge-changes`. */
export const RunKnowledgeChanges = z
  .object({
    runId: Uuid,
    taskId: Uuid,
    companyId: Uuid,
    /** Distinct corrected versions visible to the reader. */
    total: z.number().int().min(0),
    /**
     * ADR-0186: the keys of all `total` corrected versions (listed or not), each naming the
     * version with its lineage head and whether that head is invalidated. An acceptance names them
     * (`reviewedKnowledge`) and is refused when a version is corrected otherwise since.
     */
    correctionKeys: z.array(KnowledgeCorrectionKey),
    items: z.array(RunKnowledgeChange),
    /** Successful knowledge_search calls of the run, and those recorded before receipts existed. */
    searches: z.number().int().min(0),
    unrecordedSearches: z.number().int().min(0),
    /** The unrecorded calls' places (at most 20). */
    unrecorded: z.array(RunEventPlace),
  })
  .strict()
  .meta({ id: 'RunKnowledgeChanges' });
