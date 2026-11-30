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
    /**
     * ADR-0181: only rows nobody has decided for the current correction (what a
     * `knowledge_correction` work-queue item counts). The count and pages follow the filter.
     */
    review: z.enum(['undecided']).optional(),
    /** ADR-0181: only acceptances of tasks in this project. */
    project: Uuid.optional(),
  })
  .strict();

/**
 * ADR-0176: a teammate's decision on one accepted-work row, for the correction shown: reviewed with
 * no change needed (and why), or a follow-up task created with it. Immutable; a later correction
 * of the lineage is a fresh review, so only the decision for the current correction is shown.
 */
export const KnowledgeAcceptedWorkReview = z
  .object({
    id: Uuid,
    transitionId: Uuid,
    outcome: z.enum(['no_change', 'follow_up']),
    /** Why no change is needed (untrusted text); null for a follow-up. */
    reason: z.string().nullable(),
    /** The follow-up task (its current title and state); null for "no change". */
    followUp: z
      .object({ taskId: Uuid, title: z.string(), state: z.enum(TASK_STATES) })
      .strict()
      .nullable(),
    decidedBy: Uuid,
    decidedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'KnowledgeAcceptedWorkReview' });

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
    /** ADR-0176: the team's decision for the correction shown; null while nobody has decided. */
    review: KnowledgeAcceptedWorkReview.nullable(),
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

/**
 * ADR-0176: the correction a decision is made against, exactly as the row showed it. The API
 * rechecks it (and the receipt relationship, and the visibility of the whole lineage) when the
 * decision is submitted; any difference is `knowledge_correction_changed` (409).
 */
export const KnowledgeAcceptedWorkCorrectionRef = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('superseded'),
      /** The version that directly replaced the received one. */
      successorId: Uuid,
      /** The lineage's latest version shown. */
      currentId: Uuid,
      /** Whether that latest version was shown invalidated. */
      currentInvalidated: z.boolean(),
    })
    .strict(),
  z.object({ kind: z.literal('invalidated') }).strict(),
]);

/**
 * `POST /v1/knowledge/{knowledgeId}/accepted-work/reviews`: one decision on one row. A follow-up
 * is a new backlog task in the accepted task's project with only the title and criteria the
 * person wrote (no knowledge text is copied), created with its provenance in one transaction.
 */
export const KnowledgeAcceptedWorkReviewCreate = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.literal('no_change'),
      transitionId: Uuid,
      correction: KnowledgeAcceptedWorkCorrectionRef,
      reason: z.string().trim().min(1).max(2000),
    })
    .strict(),
  z
    .object({
      outcome: z.literal('follow_up'),
      transitionId: Uuid,
      correction: KnowledgeAcceptedWorkCorrectionRef,
      title: z.string().trim().min(1).max(300),
      acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    })
    .strict(),
]);

/**
 * The decision now on the row. `created` is false when another teammate decided first (the
 * second of two concurrent decisions): the body is then the winning decision, unchanged.
 */
export const KnowledgeAcceptedWorkReviewResult = z
  .object({ created: z.boolean(), review: KnowledgeAcceptedWorkReview })
  .strict()
  .meta({ id: 'KnowledgeAcceptedWorkReviewResult' });

/**
 * ADR-0181: where a follow-up task came from, for `GET /v1/tasks/{taskId}/knowledge-origin`:
 * the ADR-0176 decision that created it, the acceptance it reviews and the correction it was
 * decided against. Resolved as the current reader: `origin` is null unless the reader can read
 * the version's whole lineage now (a restricted version or successor hides it, with no hint)
 * and the accepted task. Nothing here is stored on the task; its title, description and criteria
 * are only what the person wrote.
 */
export const TaskKnowledgeOrigin = z
  .object({
    taskId: Uuid,
    origin: z
      .object({
        reviewId: Uuid,
        decidedBy: Uuid,
        decidedAt: Timestamp,
        knowledge: z
          .object({ id: Uuid, companyId: Uuid, title: z.string(), status: KnowledgeStatus })
          .strict(),
        /** The correction the decision was made against. */
        correction: z.discriminatedUnion('kind', [
          z
            .object({
              kind: z.literal('superseded'),
              successor: z.object({ id: Uuid, title: z.string() }).strict(),
              current: z.object({ id: Uuid, title: z.string(), invalidated: z.boolean() }).strict(),
            })
            .strict(),
          z.object({ kind: z.literal('invalidated'), at: Timestamp.nullable() }).strict(),
        ]),
        /** Whether the version is still corrected exactly so (false: corrected again since). */
        stillCurrent: z.boolean(),
        /** The acceptance as its receipt froze it, and the accepted task now. */
        acceptance: z
          .object({
            transitionId: Uuid,
            acceptedAt: Timestamp,
            taskVersion: z.number().int().min(1),
            taskTitle: z.string(),
            reviewedRunId: Uuid,
            task: z.object({ id: Uuid, title: z.string(), state: z.enum(TASK_STATES) }).strict(),
          })
          .strict(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'TaskKnowledgeOrigin' });
