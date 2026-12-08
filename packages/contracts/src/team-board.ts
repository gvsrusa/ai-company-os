import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES } from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { RunAdmissionDispositions } from './admission-reservations.js';
import { PlanLaunchTask, PlanTaskKey } from './planning.js';
import { RunEventPlace, TaskState } from './runtime.js';

/**
 * Cowork 16 (docs/design/cowork/BATCH2.md §16): `GET /v1/objectives/{objectiveId}/team-board`.
 * An applied plan of the objective read as a team board: each assignment is a task the plan
 * created, with its dependencies, the employee who implements it, the person named to review it,
 * the independent review runs of its latest run (ADR-0197/0201/0206), the approvals its runs asked
 * for, the human acceptance and the evidence recorded for it. Nothing is stored for the board;
 * every fact is keyed by the id of the record it was read from, so the screen links each claim to
 * that record. Readiness is derived with the launch rules (ADR-0062, ADR-0139); a dependency read
 * that is incomplete never yields "can start".
 */
export const TeamBoardQuery = z
  .object({
    /** An applied plan draft of this objective; omitted: the latest applied one. */
    draftId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'TeamBoardQuery' });
export type TeamBoardQuery = z.infer<typeof TeamBoardQuery>;

/** Most dependency edges a board reads per assignment; more marks the read incomplete. */
export const TEAM_BOARD_DEPENDENCIES_MAX = 30;
/** Most approval requests and evidence records listed per assignment (newest first). */
export const TEAM_BOARD_APPROVALS_MAX = 10;
export const TEAM_BOARD_EVIDENCE_MAX = 20;
/** Most independent reviews listed per assignment (newest first), as the review list returns. */
export const TEAM_BOARD_REVIEWS_MAX = 20;
/** Most other applied plans of the objective offered for selection (newest first). */
export const TEAM_BOARD_PLANS_MAX = 20;

/**
 * One edge from an assignment to the work it waits for. `satisfied` edges no longer hold it back:
 * the work was accepted or cancelled, or a delivered capability request stands in for it (the
 * launch rule's exception). `blocking` edges are current blockers. `key` is set when the other
 * task belongs to the same plan, so the board can link the two assignments.
 */
export const TeamBoardDependency = z
  .object({
    taskId: Uuid,
    title: z.string(),
    state: TaskState,
    key: PlanTaskKey.nullable(),
    status: z.enum(['satisfied', 'blocking']),
    satisfiedBy: z.enum(['accepted', 'cancelled', 'capability']).nullable(),
    /** The delivered capability request that satisfies the edge, when that is why. */
    capabilityRequestId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'TeamBoardDependency' });

/**
 * One independent, read-only review run of the assignment's latest run (ADR-0197). `current` is
 * false once the pull request head moved past the reviewed commit; its findings then no longer
 * describe the change. `mandateId` is set when a mandate's handoff started it (ADR-0201/0206).
 * Findings are AI findings: they are never an acceptance.
 */
export const TeamBoardReview = z
  .object({
    reviewRunId: Uuid,
    agent: z.object({ id: Uuid, name: z.string() }).strict(),
    state: z.enum(RUN_STATES),
    outcome: z.string().nullable(),
    headSha: z.string().regex(/^[0-9a-f]{40}$/),
    bundleDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    requestedAt: Timestamp,
    current: z.boolean(),
    mandateId: Uuid.nullable(),
    findings: z
      .object({
        high: z.number().int().min(0),
        medium: z.number().int().min(0),
        low: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'TeamBoardReview' });

/** A recorded evidence record about the assignment or one of its runs, as pinned when observed. */
export const TeamBoardEvidenceRef = z
  .object({
    evidenceId: Uuid,
    evidenceType: z.string(),
    subjectType: z.enum(['task', 'run']),
    subjectId: Uuid,
    origin: z.string(),
    digest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .nullable(),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TeamBoardEvidenceRef' });

/**
 * Where an assignment stands, derived from its records and the launch rules:
 * - `startable`: nothing blocks it and the launch rules found no blocking reason for its employee;
 * - `waiting`: a dependency is a current blocker (`blockerTaskId`);
 * - `unassigned`: no employee is chosen (no launch, assignee or run), so readiness is not claimed;
 * - `held`: the launch rules refuse it now (`code`/`message`: a paused employee, a model route the
 *   policy disallows, an exhausted spend limit, a failed authorization…);
 * - `authorized`: a one-shot authorization will start it once its dependencies are accepted;
 * - `underway`: it is running or in review; `stopped`: it is blocked or failed;
 * - `finished`: accepted or cancelled;
 * - `unknown`: its dependencies could not all be read, so nothing is claimed.
 */
export const TeamBoardReadiness = z
  .object({
    status: z.enum([
      'startable',
      'waiting',
      'unassigned',
      'held',
      'authorized',
      'underway',
      'stopped',
      'finished',
      'unknown',
    ]),
    code: z.string().nullable(),
    message: z.string().nullable(),
    blockerTaskId: Uuid.nullable(),
  })
  .strict()
  .meta({ id: 'TeamBoardReadiness' });

/**
 * How far the work has come, each a distinct record: applied (no run yet), a run queued or
 * running, a run that failed or was cancelled, a run that completed but is unverified, an
 * independent review requested, AI findings received on the current head, a review whose head
 * moved, and a human acceptance. Cancelled tasks are `cancelled`.
 */
export const TeamBoardStage = z.enum([
  'applied',
  'run_active',
  'run_ended',
  'completed_unverified',
  'review_requested',
  'findings_received',
  'review_stale',
  'accepted',
  'cancelled',
]);

const Agent = z.object({ id: Uuid, name: z.string() }).strict();

/** One assignment of the selected plan: a task it created, keyed by plan key and task id. */
export const TeamBoardTask = z
  .object({
    key: PlanTaskKey,
    position: z.number().int().min(0),
    taskId: Uuid,
    title: z.string(),
    state: TaskState,
    version: Version,
    stage: TeamBoardStage,
    /**
     * Who implements it: the employee the launch chose, else the employee of its latest run, else
     * the task's assignee. Null when none was chosen.
     */
    implementer: Agent.extend({ source: z.enum(['launch', 'run', 'assignee']) })
      .strict()
      .nullable(),
    /** The person named to review the task, when one was named. */
    reviewerUserId: Uuid.nullable(),
    /** The latest recorded transition into the current state (the inbox's semantics). */
    entered: z
      .object({
        transitionId: Uuid,
        at: Timestamp,
        actorType: z.enum(['human', 'agent', 'service']),
        actorId: Uuid,
      })
      .strict()
      .nullable(),
    dependencies: z.array(TeamBoardDependency).max(TEAM_BOARD_DEPENDENCIES_MAX),
    /** False when the task has more edges than were read; readiness is then `unknown`. */
    dependenciesComplete: z.boolean(),
    readiness: TeamBoardReadiness,
    launch: PlanLaunchTask.shape.launch,
    /** The latest implementing (non-review) run of the task. */
    run: z
      .object({
        id: Uuid,
        agent: Agent,
        state: z.enum(RUN_STATES),
        /** `completed_unverified` finished but is not an acceptance. */
        outcome: z.enum(RUN_OUTCOMES).nullable(),
        mandateId: Uuid.nullable(),
        queuedAt: Timestamp,
        started: z.object({ at: Timestamp, place: RunEventPlace }).strict().nullable(),
        endedAt: Timestamp.nullable(),
        /** The run's latest recorded pull request and its head now. */
        pullRequest: z
          .object({
            id: Uuid,
            number: z.number().int().positive(),
            url: z.string(),
            headSha: z.string().regex(/^[0-9a-f]{40}$/),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
    reviews: z.array(TeamBoardReview).max(TEAM_BOARD_REVIEWS_MAX),
    /** Approval requests its runs asked for, pending first, then newest. */
    approvals: z
      .array(
        z
          .object({
            id: Uuid,
            runId: Uuid,
            action: z.string(),
            status: z.enum([
              'pending',
              'approved',
              'rejected',
              'expired',
              'revoked',
              'executed',
              'failed',
            ]),
            requestedAt: Timestamp,
          })
          .strict(),
      )
      .max(TEAM_BOARD_APPROVALS_MAX),
    /**
     * The latest acceptance of the task by a person (in review → accepted), with its receipt when
     * one was kept: the version accepted, the run named and how many criteria were assessed as
     * supported. Null while the task is not accepted.
     */
    acceptance: z
      .object({
        transitionId: Uuid,
        acceptedBy: Uuid,
        actorType: z.enum(['human', 'agent', 'service']),
        acceptedAt: Timestamp,
        receipt: z
          .object({
            taskVersion: Version,
            reviewedRunId: Uuid.nullable(),
            evidenceBasis: z.enum(['cited', 'none_cited', 'not_stated']),
            criteria: z
              .object({
                total: z.number().int().min(0),
                supported: z.number().int().min(0),
                assessed: z.boolean(),
              })
              .strict(),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
    evidence: z.array(TeamBoardEvidenceRef).max(TEAM_BOARD_EVIDENCE_MAX),
    /** Whether more evidence records exist than are listed. */
    evidenceTruncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'TeamBoardTask' });

/**
 * The board for one applied plan. `plan` is null when the objective has no applied plan (an
 * authorized empty board, distinct from a denied or failed read). `plans` lists the objective's
 * applied plans so the reader can switch between them; `viewer` says which existing actions the
 * caller's role may take (each is still checked by its own handler).
 */
export const TeamBoard = z
  .object({
    objectiveId: Uuid,
    plan: z
      .object({
        draftId: Uuid,
        version: Version,
        project: z.object({ id: Uuid, name: z.string() }).strict(),
        appliedAt: Timestamp,
        appliedBy: Uuid,
      })
      .strict()
      .nullable(),
    plans: z
      .array(
        z
          .object({ draftId: Uuid, appliedAt: Timestamp, taskCount: z.number().int().min(0) })
          .strict(),
      )
      .max(TEAM_BOARD_PLANS_MAX),
    tasks: z.array(TeamBoardTask),
    /** Cowork 15b: the admission disposition of each shown run that has an admission record. */
    admission: RunAdmissionDispositions.optional(),
    viewer: z.object({ canStart: z.boolean(), canReview: z.boolean() }).strict(),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TeamBoard' });
export type TeamBoard = z.infer<typeof TeamBoard>;
export type TeamBoardTask = z.infer<typeof TeamBoardTask>;
