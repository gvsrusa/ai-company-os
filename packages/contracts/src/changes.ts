import { z } from 'zod';
import { RUN_OUTCOMES } from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { RunEventPlace, TaskState } from './runtime.js';

/**
 * Company "Changes since" (ADR-0110): what happened across a company's projects in a time window
 * the reader chose, oldest first, merged from the records that already exist (task transitions,
 * run state events, pull requests, their CI check evidence and observed state changes (ADR-0116),
 * design reviews, capability decisions). Nothing is stored for it.
 */

/** Longest window one read may span. */
export const CHANGES_MAX_WINDOW_DAYS = 90;
/** Projects one read may filter by. */
export const CHANGES_MAX_PROJECTS = 50;

/** ADR-0135: every entry, or only those the caller has not marked reviewed. */
export const CHANGES_VIEWS = ['all', 'unreviewed'] as const;

export const ChangesQuery = z
  .object({
    /** Lower bound (exclusive). The upper bound is fixed by the first page (see `window`). */
    since: Timestamp,
    /**
     * ADR-0140: upper bound (inclusive) of an earlier period, for reading back past the latest
     * window; not in the future, after `since`, and at most CHANGES_MAX_WINDOW_DAYS from it.
     * Without it the first page ends now. Bound to the cursor and the review token.
     */
    until: Timestamp.optional(),
    /** Only changes in these projects of the company (one id, or the parameter repeated). */
    project: z.union([Uuid, z.array(Uuid).min(1).max(CHANGES_MAX_PROJECTS)]).optional(),
    /** From `nextCursor`; it carries the upper bound and is bound to `since` and `project`. */
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    /**
     * ADR-0135: `unreviewed` returns only entries the caller has not marked reviewed (their own
     * marks; a teammate's do not count). The cursor is bound to it.
     */
    view: z.enum(CHANGES_VIEWS).default('all'),
  })
  .strict()
  .meta({ id: 'ChangesQuery' });

export const ChangeKind = z.enum([
  'task_transition',
  'run_queued',
  /** Cowork 03: the worker recorded the run's start (its RUN_STARTED event). */
  'run_started',
  'run_outcome',
  'pull_request_opened',
  'pull_request_checks',
  'pull_request_state',
  'pull_request_reported',
  'design_review',
  'capability_decision',
  'requirement_agreed',
  'requirement_replaced',
  'requirement_dropped',
  'requirement_tasks_carried',
  'task_followed_up',
  /** ADR-0158: a plan's review handed to a teammate with a question ("Review requested"). */
  'plan_review_requested',
  /** ADR-0158: that teammate's answer and the return it committed ("Answered and returned"). */
  'plan_review_returned',
  /** ADR-0188: a task's named reviewer asked a teammate about one cited record. */
  'task_review_asked',
  /** ADR-0188: the reviewer asked the same question of someone else instead (one handoff). */
  'task_review_redirected',
  /** ADR-0188: the teammate answered, handing the decision back to the reviewer. */
  'task_review_answered',
  /** ADR-0188: the teammate returned the question to the reviewer as the wrong person. */
  'task_review_returned',
]);

/** The record an entry was read from; `(type, id)` is unique and never changes. */
export const ChangeSource = z
  .object({
    type: z.enum([
      'task_transition',
      'run_event',
      'pull_request',
      'evidence_record',
      'pull_request_state_change',
      'pull_request_webhook_event',
      'design_review',
      'capability_decision',
      'requirement_decision',
      'requirement_carry_forward',
      'task_follow_up',
      /** ADR-0158: the immutable handoff that asked the question (its assignment). */
      'plan_review_question',
      /** ADR-0158: the immutable answer; its paired return handoff is not a second entry. */
      'plan_review_answer',
      /**
       * ADR-0188: a task review question as asked (id: the question). A redirect is the
       * successor question only: the withdrawal it committed is not an entry of its own.
       */
      'task_review_question',
      /** ADR-0188: the question's answer (id: the question; recorded once). */
      'task_review_answer',
      /** ADR-0188: the question's return to its reviewer (id: the question; recorded once). */
      'task_review_return',
    ]),
    id: Uuid,
  })
  .strict();

const Ref = z.object({ id: Uuid, name: z.string() }).strict();
/** A requirement as an entry names it (ADR-0126). */
const RequirementKeyRef = z.object({ id: Uuid, key: z.string() }).strict();
const PullRequestState = z.enum(['open', 'closed', 'merged']);
const Sha = z.string().regex(/^[0-9a-f]{40}$/);
/** ADR-0188: what every task review question handoff names (see the entries below). */
const TaskReviewHandoff = {
  questionId: Uuid,
  reviewTransitionId: Uuid,
  from: Uuid,
  to: Uuid,
  current: z.boolean(),
};

/**
 * Run event entries (`run_queued`, `run_started`, `run_outcome`) carry `place` (Cowork 03,
 * ADR-0149): the event's sequence, its 1-based position in the run timeline and the `after` of the
 * inspector page that holds it, so a link opens that exact event even past the first page. Optional
 * only so responses recorded before it was added still decode; the API always sends it.
 */
export const ChangeDetail = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('task_transition'),
      from: TaskState,
      to: TaskState,
      /** Untrusted text as recorded; render as plain text. */
      reason: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('run_queued'),
      runId: Uuid,
      agentName: z.string(),
      place: RunEventPlace.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('run_started'),
      runId: Uuid,
      agentName: z.string(),
      place: RunEventPlace.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('run_outcome'),
      runId: Uuid,
      agentName: z.string(),
      place: RunEventPlace.optional(),
      /** The run's recorded outcome; `completed_unverified` is not an acceptance. */
      outcome: z.enum(RUN_OUTCOMES),
      failureReason: z.string().nullable(),
      /**
       * ADR-0193: set when this terminal event is an owner's closure of a run whose outcome was
       * unknown (ADR-0097): the event is marked as that closure and the same tenant's
       * abandonment record for the run names who decided and when. The entry's actor is then
       * that person, and the remote outcome stays unknown: it is no observed agent failure.
       * Null for every other terminal event, whatever its free text says.
       */
      closedBy: z
        .object({ userId: Uuid, decidedAt: Timestamp, remoteOutcome: z.literal('unknown') })
        .strict()
        .nullable(),
    })
    .strict(),
  z.object({ kind: z.literal('pull_request_opened'), number: z.number().int() }).strict(),
  z
    .object({
      kind: z.literal('pull_request_checks'),
      number: z.number().int(),
      /** As observed (`success`, `failure`, `pending`…), or `observed` when none was reported. */
      status: z.string(),
    })
    .strict(),
  z
    .object({
      /** ADR-0116: GitHub reported a state other than the stored one (closed, reopened, merged). */
      kind: z.literal('pull_request_state'),
      number: z.number().int(),
      from: PullRequestState,
      to: PullRequestState,
      /** When the read that observed it started (the entry's `at` is when it was recorded). */
      observedAt: Timestamp,
      /** The head GitHub reported with the change. */
      headSha: Sha,
      /** For a merge, as GitHub reported it; null otherwise or when not reported. */
      mergeCommitSha: Sha.nullable(),
      mergedAt: Timestamp.nullable(),
      /**
       * The login GitHub names as the merger (untrusted provider text, not a platform identity;
       * the entry's actor is whoever caused the read).
       */
      mergedBy: z.string().nullable(),
      /** A refresh of the pull request, or an approved merge request GitHub reported merged. */
      via: z.enum(['refresh', 'approved_merge']),
    })
    .strict(),
  z
    .object({
      /**
       * ADR-0121: a verified GitHub delivery reported the pull request closed or reopened. A
       * report, not an observation: `refreshedState` (with `refreshedAt`) is the last state a
       * refresh read, which review and merge controls use; the delivery never changes it. The
       * entry's `at` is when the delivery was received; its actor is the connection.
       */
      kind: z.literal('pull_request_reported'),
      number: z.number().int(),
      action: z.enum(['closed', 'reopened']),
      /** For a close, whether GitHub's payload said merged; null for a reopen or when absent. */
      merged: z.boolean().nullable(),
      /** The login GitHub named as the sender (untrusted provider text); null when not supplied. */
      sender: z.string().nullable(),
      /** When the delivery was received. */
      receivedAt: Timestamp,
      /** The pull request's `updated_at` in the payload (provider-reported), when supplied. */
      reportedAt: Timestamp.nullable(),
      /** GitHub's delivery id (X-GitHub-Delivery). */
      deliveryId: z.string(),
      refreshedState: PullRequestState,
      refreshedAt: Timestamp,
      /**
       * The observed state change this delivery is associated with: the first one read after the
       * delivery arrived, when it reached the reported state and no other report of this pull
       * request arrived in between. Null when the evidence does not support an association.
       */
      confirmedBy: z.object({ changeId: Uuid, observedAt: Timestamp }).strict().nullable(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('design_review'),
      decision: z.string(),
      conceptTitle: z.string(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('capability_decision'),
      decision: z.string(),
      from: z.string(),
      to: z.string(),
      reason: z.string(),
    })
    .strict(),
  /**
   * ADR-0126: a person's decision about a requirement, read from its immutable record. The
   * entry's actor is that person and its `at` when it was recorded. Versions are the
   * requirement's before and after (`fromVersion` null when not recorded, on history).
   */
  z
    .object({
      kind: z.literal('requirement_agreed'),
      key: z.string(),
      fromVersion: Version.nullable(),
      toVersion: Version,
    })
    .strict(),
  z
    .object({
      /** Replaced: one decision, though the same transaction created the successor (a draft). */
      kind: z.literal('requirement_replaced'),
      key: z.string(),
      successor: RequirementKeyRef,
      /** The reason given (untrusted text; plain text). Null on history recorded without one. */
      reason: z.string().nullable(),
      fromVersion: Version.nullable(),
      toVersion: Version,
    })
    .strict(),
  z
    .object({
      kind: z.literal('requirement_dropped'),
      key: z.string(),
      reason: z.string().nullable(),
      fromVersion: Version.nullable(),
      toVersion: Version,
    })
    .strict(),
  z
    .object({
      /** ADR-0121: tasks of a replaced requirement linked to its agreed successor as well. */
      kind: z.literal('requirement_tasks_carried'),
      predecessor: RequirementKeyRef.extend({ version: Version }).strict(),
      successor: RequirementKeyRef.extend({ version: Version }).strict(),
      tasks: z.array(z.object({ id: Uuid, title: z.string() }).strict()),
    })
    .strict(),
  z
    .object({
      /**
       * ADR-0131: a person created a fresh task (the entry's task) on an agreed successor for
       * started work of the replaced predecessor. Task creation only: the original task keeps
       * its runs, acceptance and cited evidence. Titles are current display values.
       */
      kind: z.literal('task_followed_up'),
      /** The original task it follows (linked to the predecessor). */
      follows: z.object({ id: Uuid, title: z.string() }).strict(),
      /** The successor the new task is linked to, at the version the follow-up recorded. */
      successor: RequirementKeyRef.extend({ version: Version }).strict(),
      predecessor: RequirementKeyRef,
    })
    .strict(),
  /**
   * ADR-0158: a person handed a ready plan's review to a teammate with a question, from the
   * question's immutable assignment: who asked whom, at which plan version. The question text
   * stays on the authorized draft page; `assignmentId` names the exchange there.
   */
  z
    .object({
      kind: z.literal('plan_review_requested'),
      objective: Ref,
      draftId: Uuid,
      assignmentId: Uuid,
      askedBy: Uuid,
      askedOf: Uuid,
      draftVersion: Version,
    })
    .strict(),
  /**
   * ADR-0158: the teammate answered and returned the plan in one commit, from the immutable
   * answer: who answered, at which reviewed plan version, and who received the plan back. The
   * answer text stays on the draft page; `assignmentId` is the question's exchange.
   */
  z
    .object({
      kind: z.literal('plan_review_returned'),
      objective: Ref,
      draftId: Uuid,
      assignmentId: Uuid,
      answeredBy: Uuid,
      returnedTo: Uuid,
      reviewedVersion: Version,
      /** The version the question was asked at. */
      askedAtVersion: Version,
    })
    .strict(),
  /**
   * ADR-0188: a task review question handoff, read from the question's own record: who handed
   * the decision (`from`, the entry's actor) to whom (`to`), in which review episode
   * (`reviewTransitionId`, the task's move into review it was asked in). The question, answer and
   * return reason stay on the task. `current` says whether that review is still the one the task
   * is in now (an earlier review's exchange is history on the task page).
   */
  z.object({ kind: z.literal('task_review_asked'), ...TaskReviewHandoff }).strict(),
  z
    .object({
      kind: z.literal('task_review_redirected'),
      ...TaskReviewHandoff,
      /** The question withdrawn in the same transaction, and the teammate it had asked. */
      replacesQuestionId: Uuid,
      previousAssignee: Uuid,
    })
    .strict(),
  z.object({ kind: z.literal('task_review_answered'), ...TaskReviewHandoff }).strict(),
  z.object({ kind: z.literal('task_review_returned'), ...TaskReviewHandoff }).strict(),
]);

export const ChangeItem = z
  .object({
    source: ChangeSource,
    kind: ChangeKind,
    at: Timestamp,
    actorType: z.enum(['human', 'agent', 'service']),
    actorId: Uuid,
    /** The project the subject belongs to (for a capability decision, the requesting project). */
    project: Ref,
    /** A capability decision's other project (the provider), when it is a different one. */
    counterpartProject: Ref.nullable(),
    /**
     * The task the entry is grouped under; null for design reviews, capability decisions and
     * requirement decisions (grouped under the requirement).
     */
    task: z.object({ id: Uuid, title: z.string(), state: TaskState }).strict().nullable(),
    /** What the entry links to. */
    subject: z
      .object({
        type: z.enum([
          'task',
          'agent_run',
          'pull_request',
          'design_brief',
          'capability_request',
          'requirement',
          /** ADR-0158: a plan draft (its objective's page opens it). */
          'plan_draft',
        ]),
        id: Uuid,
        title: z.string(),
      })
      .strict(),
    detail: ChangeDetail,
    /** ADR-0135: when the caller marked this entry reviewed; null when they have not. */
    reviewedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ChangeItem' });

/** Oldest first within `(since, until]`; `nextCursor` continues the same window. */
export const ChangesPage = z
  .object({
    window: z.object({ since: Timestamp, until: Timestamp }).strict(),
    items: z.array(ChangeItem),
    nextCursor: z.string().nullable(),
    /**
     * ADR-0135: marks exactly the entries of this page reviewed for the caller (POST it to
     * `…/changes/reviews` with the same `since` and `project`); bound to the caller, the company,
     * the window start and the project filter. Null when the page has no entries.
     */
    reviewToken: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'ChangesPage' });

/** Longest a review token stays usable (ADR-0135). */
export const CHANGE_REVIEW_TOKEN_TTL_HOURS = 24;

/** ADR-0135: mark the entries one page returned as reviewed by the caller. */
export const ChangeReviewCreate = z
  .object({
    /** `reviewToken` of the page. */
    token: z.string().min(1).max(16_384),
    /** The page's `since`, as it was requested. */
    since: Timestamp,
    /** ADR-0140: the page's `until`, as it was requested (omit when the page had none). */
    until: Timestamp.optional(),
    /** The page's project filter, as it was requested (omit for every project). */
    project: z.array(Uuid).min(1).max(CHANGES_MAX_PROJECTS).optional(),
  })
  .strict()
  .meta({ id: 'ChangeReviewCreate' });

export const ChangeReviewResult = z
  .object({
    /** Entries newly marked by this request. */
    marked: z.number().int().min(0),
    /** Entries of the page the caller had already marked (marking again changes nothing). */
    alreadyReviewed: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'ChangeReviewResult' });
