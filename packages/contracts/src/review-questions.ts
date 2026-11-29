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

/** ADR-0172: why the teammate asked can no longer answer an open question. */
export const ReviewQuestionStranded = z.enum([
  'not_a_member',
  'suspended',
  'invited',
  'role_cannot_answer',
]);

/**
 * ADR-0172: "Ask someone else". The reviewer withdraws a stranded question and asks the same
 * text about the same record of another teammate, in one step, within the review the form was
 * opened in. The original keeps its teammate, text and history; the successor is a new question.
 */
export const ReviewQuestionRedirect = z
  .object({
    /** The review the form was opened in; a later review refuses it (`review_changed`). */
    reviewTransitionId: Uuid,
    /** The new teammate: an active owner, admin or member other than the reviewer. */
    assigneeUserId: Uuid,
  })
  .strict()
  .meta({ id: 'ReviewQuestionRedirect' });

/**
 * ADR-0178: "Return to reviewer". The teammate asked an open question of the review the task is
 * in now says they are the wrong person to answer it, with a short reason, once. The question
 * stays open but can no longer be answered; its reviewer may ask the same question about the same
 * record of someone else (`ReviewQuestionRedirect`). The reason stays in the task discussion.
 */
export const ReviewQuestionReturn = z
  .object({
    /** The review the form was opened in; a later review refuses it (`review_changed`). */
    reviewTransitionId: Uuid,
    /** Why someone else should answer; plain text, shown only on the authenticated task page. */
    reason: PlainText(500),
  })
  .strict()
  .meta({ id: 'ReviewQuestionReturn' });

/** ADR-0172: the reviewer marks an answer to their question seen, for themselves only. */
export const ReviewAnswerSeen = z.object({}).strict().meta({ id: 'ReviewAnswerSeen' });
export const ReviewAnswerRead = z
  .object({
    questionId: Uuid,
    /** When the reader first marked it seen; a repeat returns the same time. */
    seenAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ReviewAnswerRead' });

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
    /**
     * ADR-0172: an open question of the current review whose teammate can no longer answer it
     * (suspended, gone, not yet joined, or in a role that cannot write): "Needs another teammate".
     * Null otherwise. The reviewer may ask someone else (`ReviewQuestionRedirect`).
     */
    stranded: ReviewQuestionStranded.nullable(),
    /** ADR-0172: the withdrawn question this one asks again of another teammate, if any. */
    replacesQuestionId: Uuid.nullable(),
    /** ADR-0172: the question that asked this one again of another teammate, if any. */
    replacedByQuestionId: Uuid.nullable(),
    /**
     * ADR-0178: its teammate returned it to the reviewer: why (plain text, discussion only) and
     * when. Null when it was not returned. A returned question is not answered.
     */
    returned: z.object({ reason: z.string(), returnedAt: Timestamp }).strict().nullable(),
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

/**
 * ADR-0178: the palette's "Review questions and answers" finder. Stored question and answer text
 * that contains `q` literally (LIKE metacharacters are plain characters), under the task
 * discussion's own read rule, optionally kept to one project (404 when not visible) and one
 * status. Filters apply before ordering and the keyset; one result per question even when both
 * sides match; newest question first, then id. The cursor is bound to the reader, text and filters.
 */
export const REVIEW_QUESTION_SEARCH_LIMIT_MAX = 25;
export const ReviewQuestionSearchQuery = z
  .object({
    q: z.string().trim().min(2).max(200),
    projectId: Uuid.optional(),
    status: ReviewQuestionStatus.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(REVIEW_QUESTION_SEARCH_LIMIT_MAX).default(20),
  })
  .strict()
  .meta({ id: 'ReviewQuestionSearchQuery' });
export type ReviewQuestionSearchQuery = z.infer<typeof ReviewQuestionSearchQuery>;

export const ReviewQuestionSearchResult = z
  .object({
    questionId: Uuid,
    taskId: Uuid,
    taskTitle: z.string(),
    projectId: Uuid,
    projectName: z.string(),
    companyId: Uuid,
    companyName: z.string(),
    /** Where `q` was found: the question, the answer, or both (still one result). */
    matched: z.enum(['question', 'answer', 'both']),
    /** A plain-text excerpt around the match (the answer's when only the answer matched). */
    excerpt: z.string(),
    status: ReviewQuestionStatus,
    endReason: z.enum(['withdrawn', 'review_ended', 'reviewer_changed']).nullable(),
    askedAt: Timestamp,
    answeredAt: Timestamp.nullable(),
    endedAt: Timestamp.nullable(),
    /** The review episode it was asked in: that move into review, and when it happened. */
    reviewTransitionId: Uuid,
    reviewStartedAt: Timestamp,
    /** Whether that review is the one the task is in now (false: a historical question). */
    current: z.boolean(),
    /** ADR-0172: the question it asked again, and the one that asked it again, if any. */
    replacesQuestionId: Uuid.nullable(),
    replacedByQuestionId: Uuid.nullable(),
    /** ADR-0178: its teammate returned it to the reviewer (the reason stays on the task page). */
    returned: z.boolean(),
  })
  .strict()
  .meta({ id: 'ReviewQuestionSearchResult' });
export type ReviewQuestionSearchResult = z.infer<typeof ReviewQuestionSearchResult>;

export const ReviewQuestionSearchPage = z
  .object({ items: z.array(ReviewQuestionSearchResult), nextCursor: z.string().nullable() })
  .strict()
  .meta({ id: 'ReviewQuestionSearchPage' });
export type ReviewQuestionSearchPage = z.infer<typeof ReviewQuestionSearchPage>;
