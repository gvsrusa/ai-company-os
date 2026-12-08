import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { PlanTaskKey } from './planning.js';
import { TaskState } from './runtime.js';
import { TeamMailClientMessageId } from './team-mail.js';

/**
 * Cowork 17b (docs/design/cowork/BATCH5.md §17b, ADR-0230 addendum): bounded child work a
 * leader assignment delegates to another assignment of the same applied plan, inside the
 * leader's active mandate (the parent authority and spend envelope).
 *
 * A delegation has a stable id and a `generation` that changes on every transition (send it as
 * `If-Match`). It is proposed (by a steward of the leader, or the leader's run), approved or
 * rejected, separately admitted (which reserves its cap inside the parent envelope), bound to
 * exactly one child run, and ended by removal, a parent stop, expiry or its run finishing. The
 * child stages shared-file successors against exact base digests; results for one path and base
 * conflict until the parent sponsor resolves them; an independent reviewer opens each pinned
 * result and records the aggregate decision against the leader's criteria.
 */

/** A running child whose last observed event is older than this has lost its heartbeat. */
export const TEAM_ASSIGNMENT_HEARTBEAT_STALE_SECONDS = 600;
/** Most permitted paths one delegation names. */
export const TEAM_ASSIGNMENT_PATHS_MAX = 20;

const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const Micros = z.number().int().min(0);

/** A shared-file path relative to the project root: no leading `/`, `\`, or `.`/`..` segment. */
export const TeamSharedPath = z
  .string()
  .min(1)
  .max(1000)
  .refine(
    (p) =>
      !p.startsWith('/') &&
      !p.includes('\\') &&
      ![...p].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) &&
      p.split('/').every((s) => s !== '' && s !== '.' && s !== '..'),
    'a relative path with no empty, . or .. segment',
  );

export const TeamAssignmentScope = z
  .object({
    summary: z.string().trim().min(1).max(2000),
    paths: z.array(TeamSharedPath).max(TEAM_ASSIGNMENT_PATHS_MAX).optional(),
  })
  .strict();

const terms = {
  childKey: PlanTaskKey,
  clientRequestId: TeamMailClientMessageId,
  scope: TeamAssignmentScope,
  capMicros: z.number().int().min(1).max(1_000_000_000_000),
  expiresAt: Timestamp,
};

/** `POST /v1/objectives/{objectiveId}/team-assignments`: a steward of the leader proposes. */
export const TeamAssignmentPropose = z
  .object({ draftId: Uuid, leaderKey: PlanTaskKey, ...terms })
  .strict()
  .refine((p) => p.leaderKey !== p.childKey, {
    path: ['childKey'],
    message: 'Delegate to another assignment than the leader',
  })
  .meta({ id: 'TeamAssignmentPropose' });
export type TeamAssignmentPropose = z.infer<typeof TeamAssignmentPropose>;

/**
 * `POST /v1/agent-runs/{runId}/team-assignments` (run envelope as bearer): the leader, plan,
 * parent mandate and sponsor come from the authenticated run and cannot be supplied.
 */
export const TeamAssignmentRunPropose = z
  .object(terms)
  .strict()
  .meta({ id: 'TeamAssignmentRunPropose' });
export type TeamAssignmentRunPropose = z.infer<typeof TeamAssignmentRunPropose>;

/** `POST /v1/team-assignments/{id}/review` (If-Match: generation). */
export const TeamAssignmentReview = z
  .object({
    decision: z.enum(['approve', 'reject']),
    note: z.string().trim().min(1).max(1000).nullable().optional(),
  })
  .strict()
  .meta({ id: 'TeamAssignmentReview' });
export type TeamAssignmentReview = z.infer<typeof TeamAssignmentReview>;

/** `POST /v1/team-assignments/{id}/admission` (If-Match: generation): no body fields. */
export const TeamAssignmentAdmit = z.object({}).strict().meta({ id: 'TeamAssignmentAdmit' });

/** `POST /v1/team-assignments/{id}/removal` (If-Match: generation). */
export const TeamAssignmentRemove = z
  .object({ reason: z.string().trim().min(1).max(1000) })
  .strict()
  .meta({ id: 'TeamAssignmentRemove' });
export type TeamAssignmentRemove = z.infer<typeof TeamAssignmentRemove>;

/** `POST /v1/team-assignments/{id}/child-run` (If-Match: generation). */
export const TeamAssignmentBindRun = z
  .object({ runId: Uuid })
  .strict()
  .meta({ id: 'TeamAssignmentBindRun' });
export type TeamAssignmentBindRun = z.infer<typeof TeamAssignmentBindRun>;

/** `POST /v1/objectives/{objectiveId}/team-assignments/reconciliation`. */
export const TeamAssignmentReconcile = z
  .object({ draftId: Uuid, leaderKey: PlanTaskKey })
  .strict()
  .meta({ id: 'TeamAssignmentReconcile' });
export type TeamAssignmentReconcile = z.infer<typeof TeamAssignmentReconcile>;

/** `POST /v1/team-assignments/{id}/results`: one staged successor of a shared file. */
export const TeamAssignmentResultStage = z
  .object({ path: TeamSharedPath, baseDigest: Digest.nullable(), artifactId: Uuid })
  .strict()
  .meta({ id: 'TeamAssignmentResultStage' });
export type TeamAssignmentResultStage = z.infer<typeof TeamAssignmentResultStage>;

/** `POST /v1/objectives/{objectiveId}/team-assignments/resolutions`: final. */
export const TeamAssignmentResolve = z
  .object({
    draftId: Uuid,
    leaderKey: PlanTaskKey,
    path: TeamSharedPath,
    baseDigest: Digest.nullable(),
    resultId: Uuid,
    note: z.string().trim().min(1).max(1000).nullable().optional(),
  })
  .strict()
  .meta({ id: 'TeamAssignmentResolve' });
export type TeamAssignmentResolve = z.infer<typeof TeamAssignmentResolve>;

/** `POST /v1/objectives/{objectiveId}/team-assignments/reviews`: the aggregate decision. */
export const TeamAssignmentAggregateReview = z
  .object({
    draftId: Uuid,
    leaderKey: PlanTaskKey,
    decision: z.enum(['accepted', 'returned']),
    note: z.string().trim().min(1).max(2000),
    resultIds: z.array(Uuid).min(1).max(50),
    /** One verdict per criterion of the leader, in order. */
    criteria: z.array(z.object({ criterion: z.string(), met: z.boolean() }).strict()).max(20),
  })
  .strict()
  .refine((r) => r.decision === 'returned' || r.criteria.every((c) => c.met), {
    path: ['decision'],
    message: 'Accept only when every criterion is met; otherwise return the work',
  })
  .meta({ id: 'TeamAssignmentAggregateReview' });
export type TeamAssignmentAggregateReview = z.infer<typeof TeamAssignmentAggregateReview>;

export const TeamAssignmentQuery = z
  .object({ draftId: Uuid.optional() })
  .strict()
  .meta({ id: 'TeamAssignmentQuery' });

export const TEAM_ASSIGNMENT_STATUSES = [
  'proposed',
  'approved',
  'rejected',
  'admitted',
  'ended',
] as const;
/** How a delegation stands: timeout (lost heartbeat), failure and removal are distinct. */
export const TEAM_ASSIGNMENT_OUTCOMES = [
  'awaiting_review',
  'rejected',
  'awaiting_admission',
  'awaiting_run',
  'running',
  'timeout',
  'succeeded',
  'failed',
  'removed',
  'parent_stopped',
  'expired',
] as const;
export type TeamAssignmentOutcome = (typeof TEAM_ASSIGNMENT_OUTCOMES)[number];
export const TEAM_ASSIGNMENT_END_REASONS = [
  'removed',
  'parent_stopped',
  'expired',
  'run_finished',
] as const;

const Employee = z.object({ id: Uuid, name: z.string() }).strict().nullable();
const Ref = z.object({ key: PlanTaskKey, taskId: Uuid, title: z.string().nullable() }).strict();
const ByAt = z.object({ by: Uuid, at: Timestamp }).strict();

export const TeamAssignment = z
  .object({
    id: Uuid,
    generation: z.number().int().positive(),
    objectiveId: Uuid,
    draftId: Uuid,
    leader: Ref,
    child: Ref.extend({ employee: Employee }),
    /** The leader's mandate the work is delegated under, its sponsor and (agent) proposing run. */
    parent: z
      .object({ mandateId: Uuid, sponsorId: Uuid, runId: Uuid.nullable(), active: z.boolean() })
      .strict(),
    proposedBy: z
      .object({ kind: z.enum(['person', 'agent']), userId: Uuid, runId: Uuid.nullable() })
      .strict(),
    clientRequestId: TeamMailClientMessageId,
    scope: z.object({ summary: z.string(), paths: z.array(z.string()) }).strict(),
    capMicros: z.number().int().positive(),
    expiresAt: Timestamp,
    status: z.enum(TEAM_ASSIGNMENT_STATUSES),
    outcome: z.enum(TEAM_ASSIGNMENT_OUTCOMES),
    review: ByAt.extend({ note: z.string().nullable() }).nullable(),
    admission: ByAt.extend({ reservedMicros: z.number().int().positive() }).nullable(),
    run: z
      .object({
        id: Uuid,
        state: z.string().nullable(),
        boundAt: Timestamp,
        /** The last event the run recorded; null when it has recorded none. */
        lastHeartbeatAt: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
    end: ByAt.extend({
      reason: z.enum(TEAM_ASSIGNMENT_END_REASONS),
      note: z.string().nullable(),
    }).nullable(),
    /** The child run's model spend: settled, held and of unknown outcome; and what it charges. */
    spend: z
      .object({
        consumedMicros: Micros,
        outstandingMicros: Micros,
        ambiguousMicros: Micros,
        chargedMicros: Micros,
      })
      .strict(),
    settlement: z
      .object({ settledMicros: Micros, ambiguousMicros: Micros, at: Timestamp })
      .strict()
      .nullable(),
    createdAt: Timestamp,
    viewer: z
      .object({
        canReview: z.boolean(),
        canAdmit: z.boolean(),
        canRemove: z.boolean(),
        canBind: z.boolean(),
        canStage: z.boolean(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'TeamAssignment' });
export type TeamAssignment = z.infer<typeof TeamAssignment>;

/** One staged successor, pinned by digest. Bytes are read through the content endpoint. */
export const TeamAssignmentResult = z
  .object({
    id: Uuid,
    assignmentId: Uuid,
    generation: z.number().int().positive(),
    childKey: PlanTaskKey,
    leaderKey: PlanTaskKey,
    path: z.string(),
    baseDigest: Digest.nullable(),
    artifactId: Uuid,
    runId: Uuid,
    digest: Digest,
    sizeBytes: z.number().int().min(0),
    contentType: z.string(),
    submittedBy: Uuid,
    createdAt: Timestamp,
    openedByViewer: z.boolean(),
    intact: z.boolean(),
  })
  .strict()
  .meta({ id: 'TeamAssignmentResult' });
export type TeamAssignmentResult = z.infer<typeof TeamAssignmentResult>;

export const TeamAssignmentResolution = z
  .object({
    id: Uuid,
    leaderKey: PlanTaskKey,
    path: z.string(),
    baseDigest: Digest.nullable(),
    chosenResultId: Uuid,
    by: Uuid,
    note: z.string().nullable(),
    at: Timestamp,
  })
  .strict()
  .meta({ id: 'TeamAssignmentResolution' });
export type TeamAssignmentResolution = z.infer<typeof TeamAssignmentResolution>;

export const TeamAssignmentConflict = z
  .object({
    path: z.string(),
    baseDigest: Digest.nullable(),
    resultIds: z.array(Uuid).min(2),
    resolution: TeamAssignmentResolution.nullable(),
  })
  .strict();
export type TeamAssignmentConflict = z.infer<typeof TeamAssignmentConflict>;

/** An aggregate decision with its immutable selection of pinned result digests. */
export const TeamAssignmentAggregate = z
  .object({
    id: Uuid,
    leaderKey: PlanTaskKey,
    authorId: Uuid,
    reviewerId: Uuid,
    decision: z.enum(['accepted', 'returned']),
    note: z.string(),
    selection: z.array(
      z
        .object({
          resultId: Uuid,
          assignmentId: Uuid,
          generation: z.number().int().positive(),
          childKey: PlanTaskKey,
          path: z.string(),
          baseDigest: Digest.nullable(),
          digest: Digest,
          submittedBy: Uuid,
        })
        .strict(),
    ),
    criteria: z.array(z.object({ criterion: z.string(), met: z.boolean() }).strict()),
    conflicts: z.array(
      z
        .object({
          path: z.string(),
          baseDigest: Digest.nullable(),
          chosenResultId: Uuid,
          resolutionId: Uuid,
        })
        .strict(),
    ),
    selectionDigest: Digest,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TeamAssignmentAggregate' });
export type TeamAssignmentAggregate = z.infer<typeof TeamAssignmentAggregate>;

const ParentBound = z
  .object({
    mandateId: Uuid,
    sponsorId: Uuid.nullable(),
    status: z.enum(['active', 'revoked', 'expired']).nullable(),
    expiresAt: Timestamp.nullable(),
    budgetMicros: Micros,
    reviewShareMicros: Micros,
    envelopeMicros: z.number().int(),
    parentSpentMicros: Micros,
    childrenChargedMicros: Micros,
    /** Envelope minus the parent's own spend and every child's charge; negative if overspent. */
    remainingMicros: z.number().int(),
  })
  .strict();

export const TEAM_ASSIGNMENT_REVIEW_BLOCKS = [
  'role',
  'author',
  'steward',
  'proposer',
  'submitter',
] as const;

export const TeamAssignmentLeader = z
  .object({
    key: PlanTaskKey,
    taskId: Uuid,
    title: z.string(),
    criteria: z.array(z.string()),
    actsFor: z.boolean(),
    parent: ParentBound.nullable(),
    delegations: z.array(TeamAssignment),
    results: z.array(TeamAssignmentResult),
    conflicts: z.array(TeamAssignmentConflict),
    reviews: z.array(TeamAssignmentAggregate),
    viewer: z
      .object({
        canPropose: z.boolean(),
        canDecide: z.boolean(),
        canReview: z.boolean(),
        reviewBlockedBy: z.enum(TEAM_ASSIGNMENT_REVIEW_BLOCKS).nullable(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'TeamAssignmentLeader' });
export type TeamAssignmentLeader = z.infer<typeof TeamAssignmentLeader>;

/** `GET /v1/objectives/{objectiveId}/team-assignments`. */
export const TeamAssignmentBoard = z
  .object({
    objectiveId: Uuid,
    draftId: Uuid.nullable(),
    observedAt: Timestamp,
    assignments: z.array(
      z
        .object({
          key: PlanTaskKey,
          taskId: Uuid,
          title: z.string(),
          state: TaskState,
          employee: Employee,
          actsFor: z.boolean(),
        })
        .strict(),
    ),
    leaders: z.array(TeamAssignmentLeader),
    viewer: z.object({ userId: Uuid, writer: z.boolean() }).strict(),
  })
  .strict()
  .meta({ id: 'TeamAssignmentBoard' });
export type TeamAssignmentBoard = z.infer<typeof TeamAssignmentBoard>;

/** `POST .../reconciliation`: what each delegation of the leader was charged and released. */
export const TeamAssignmentReconciliation = z
  .object({
    objectiveId: Uuid,
    draftId: Uuid,
    leaderKey: PlanTaskKey,
    reconciled: z.array(
      z
        .object({
          assignmentId: Uuid,
          outcome: z.enum(TEAM_ASSIGNMENT_OUTCOMES),
          endReason: z.enum(TEAM_ASSIGNMENT_END_REASONS).nullable(),
          reservedMicros: Micros,
          settledMicros: Micros.nullable(),
          ambiguousMicros: Micros.nullable(),
          releasedMicros: Micros,
          disposition: z.enum(['nothing_reserved', 'settled', 'reconciliation_required']),
        })
        .strict(),
    ),
    delegations: z.array(TeamAssignment),
    parents: z.array(
      z
        .object({
          mandateId: Uuid,
          envelopeMicros: z.number().int(),
          parentSpentMicros: Micros,
          childrenChargedMicros: Micros,
          remainingMicros: z.number().int(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'TeamAssignmentReconciliation' });
export type TeamAssignmentReconciliation = z.infer<typeof TeamAssignmentReconciliation>;
