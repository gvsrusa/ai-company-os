import { z } from 'zod';
import { RUN_STATES, TASK_STATES } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { KnowledgeStatus } from './knowledge.js';
import { KnowledgeCorrection } from './knowledge-changes.js';
import { RunEventPlace } from './runtime.js';

/**
 * ADR-0173: "Accepted work to revisit" on a corrected (superseded or invalidated) knowledge
 * version: each acceptance whose recorded reviewed run (`reviewed_run_id` on its immutable
 * acceptance receipt) has a committed knowledge receipt (ADR-0160) of exactly this version, and
 * that was recorded before the correction. One row per acceptance however often the run received
 * the version. Another attempt of the same task, an acceptance without a selected run, a
 * correction before the acceptance and a run whose searches predate receipts never match; no
 * match is ever inferred. The successor lineage's visibility is applied before the count and the
 * page. The relationship is "received by the reviewed run": a receipt does not show that the
 * material influenced the work. Read-only: no acceptance or task changes.
 */
export const KNOWLEDGE_ACCEPTED_WORK_PAGE_MAX = 50;

export const KnowledgeAcceptedWorkQuery = z
  .object({
    /** Opaque continuation from a previous page's `next`. */
    cursor: z.string().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(KNOWLEDGE_ACCEPTED_WORK_PAGE_MAX).default(20),
  })
  .strict();

export const KnowledgeAcceptedWorkItem = z
  .object({
    relationship: z.literal('received_by_reviewed_run'),
    /** The acceptance as its receipt froze it. */
    acceptance: z
      .object({
        transitionId: Uuid,
        acceptedAt: Timestamp,
        taskVersion: z.number().int().min(1),
        taskTitle: z.string(),
      })
      .strict(),
    /** The task now. */
    task: z.object({ id: Uuid, title: z.string(), state: z.enum(TASK_STATES) }).strict(),
    /** The reviewed run the acceptance names. */
    run: z.object({ id: Uuid, agentName: z.string(), state: z.enum(RUN_STATES) }).strict(),
    /** Receipts of this version in the reviewed run (one per call that returned it). */
    receipts: z.number().int().min(1),
    firstReceivedAt: Timestamp,
    lastReceivedAt: Timestamp,
    /** The latest call that returned it, and its place in the run inspector. */
    lastRetrieval: z.object({ eventSeq: z.number().int().min(0), place: RunEventPlace }).strict(),
  })
  .strict()
  .meta({ id: 'KnowledgeAcceptedWorkItem' });

/** `GET /v1/knowledge/{knowledgeId}/accepted-work`: latest acceptance first, paged. */
export const KnowledgeAcceptedWork = z
  .object({
    knowledgeId: Uuid,
    /** The version's status now. */
    status: KnowledgeStatus,
    /** The correction; null while the version is current or stale (nothing to revisit). */
    correction: KnowledgeCorrection.nullable(),
    /** Matching acceptances the reader can see, over all pages. */
    total: z.number().int().min(0),
    items: z.array(KnowledgeAcceptedWorkItem),
    next: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'KnowledgeAcceptedWork' });
