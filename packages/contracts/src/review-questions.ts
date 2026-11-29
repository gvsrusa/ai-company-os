import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0163: "Ask about this evidence" during task review. The task's named reviewer asks one
 * teammate about one cited record of the task (a run of the task, or an evidence record of the
 * task, its runs or its pull requests) and keeps the decision. The teammate answers once, in plain
 * text; the answer conveys no approval authority. A question belongs to the review it was asked
 * in: it ends when that review ends or changes hands, and a later review never revives it.
 */

/** Plain text, trimmed; rendered as text only. */
const PlainText = (max: number) => z.string().trim().min(1).max(max);

export const ReviewQuestionCreate = z
  .object({
    /**
     * ADR-0168: the review the form was opened in (`ReviewQuestionList.reviewTransitionId`). A
     * form from an earlier review, even one with the same reviewer, is refused (`review_changed`)
     * and records nothing.
     */
    reviewTransitionId: Uuid,
    /** The teammate asked: an active owner, admin or member other than the reviewer. */
    assigneeUserId: Uuid,
    question: PlainText(2000),
    /** Exactly one cited record: a run of this task … */
    runId: Uuid.optional(),
    /** … or an evidence record of this task, its runs or its pull requests. */
    evidenceId: Uuid.optional(),
  })
  .strict()
  .refine((v) => (v.runId === undefined) !== (v.evidenceId === undefined), {
    message: 'cite exactly one of runId or evidenceId',
    path: ['runId'],
  })
  .meta({ id: 'ReviewQuestionCreate' });

export const ReviewQuestionAnswer = z
  .object({ answer: PlainText(4000) })
  .strict()
  .meta({ id: 'ReviewQuestionAnswer' });

export const ReviewQuestionWithdraw = z.object({}).strict().meta({ id: 'ReviewQuestionWithdraw' });

export const ReviewQuestionStatus = z.enum(['open', 'answered', 'withdrawn', 'ended']);

export const ReviewQuestion = z
  .object({
    id: Uuid,
    taskId: Uuid,
    /** The task's move into review this question was asked in. */
    reviewTransitionId: Uuid,
    reviewerUserId: Uuid,
    assigneeUserId: Uuid,
    /** The cited record: a run of the task, or an evidence record (with its type). */
    cited: z.discriminatedUnion('type', [
      z.object({ type: z.literal('run'), id: Uuid }).strict(),
      z.object({ type: z.literal('evidence'), id: Uuid, evidenceType: z.string() }).strict(),
    ]),
    question: z.string(),
    status: ReviewQuestionStatus,
    answer: z.string().nullable(),
    answeredAt: Timestamp.nullable(),
    /** Why it closed without an answer: withdrawn by the reviewer, or its review ended or moved. */
    endReason: z.enum(['withdrawn', 'review_ended', 'reviewer_changed']).nullable(),
    endedAt: Timestamp.nullable(),
    createdAt: Timestamp,
    /** Whether it belongs to the review the task is in now. */
    current: z.boolean(),
  })
  .strict()
  .meta({ id: 'ReviewQuestion' });

/** Every question asked on a task, newest first: the exchange stays in the task's history. */
export const ReviewQuestionList = z
  .object({
    /** The review the task is in now (its latest move into review); null when not in review. */
    reviewTransitionId: Uuid.nullable(),
    /** Whether the caller may ask now: they are the task's named, eligible reviewer in review. */
    mayAsk: z.boolean(),
    items: z.array(ReviewQuestion),
  })
  .strict()
  .meta({ id: 'ReviewQuestionList' });
