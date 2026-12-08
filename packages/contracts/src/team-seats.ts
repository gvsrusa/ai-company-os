import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { PlanTaskKey } from './planning.js';
import { TeamMailClientMessageId } from './team-mail.js';

/**
 * Cowork 17c (docs/design/cowork/BATCH6.md §17c, ADR-0230 addendum): a team over one applied
 * plan, with stable seats, reasoning generations and per-seat recovery controls.
 *
 * A team names its workspace, one leader seat and member seats. A seat maps to exactly one
 * assignment of the plan and names the AI employee holding it; several seats may name the same
 * employee, so the seat id is the selection key everywhere. Roster edits send the team's
 * `rosterRevision` as `If-Match`; controls send the seat's `version`. A reset starts the seat's
 * next `reasoningGeneration`: earlier runs of the seat are fenced while its transcript, mail,
 * receipts and run evidence stay. Wake and retry start the next run through the ordinary start
 * path, which re-checks admission.
 */

/** Most seats one team holds. */
export const TEAM_SEATS_MAX = 50;
/** A queued or running run with no event for this long has lost its heartbeat. */
export const TEAM_SEAT_HEARTBEAT_STALE_SECONDS = 600;

export const TEAM_WORKSPACES = ['task_records'] as const;
export const TEAM_SEAT_ROLES = ['leader', 'member'] as const;
export const TEAM_SEAT_STATES = ['active', 'paused', 'removed'] as const;
/**
 * How the seat's current run reads: `dormant` is a lost heartbeat (no failure was observed),
 * distinct from an observed `failed` run and a `stopped` (cancelled) one.
 */
export const TEAM_SEAT_EXECUTIONS = [
  'idle',
  'working',
  'dormant',
  'succeeded',
  'failed',
  'stopped',
] as const;
export const TEAM_SEAT_CONTROLS = ['wake', 'retry', 'pause', 'resume', 'reset'] as const;
export type TeamSeatControlKind = (typeof TEAM_SEAT_CONTROLS)[number];
export type TeamSeatExecution = (typeof TEAM_SEAT_EXECUTIONS)[number];

const ClientRequestId = TeamMailClientMessageId;

export const TeamSeatInput = z
  .object({ assignmentKey: PlanTaskKey, agentId: Uuid, role: z.enum(TEAM_SEAT_ROLES) })
  .strict();

/** `POST /v1/objectives/{objectiveId}/teams`: set up the one active team of an applied plan. */
export const TeamCreate = z
  .object({
    draftId: Uuid,
    clientRequestId: ClientRequestId,
    name: z.string().trim().min(1).max(200),
    workspace: z.enum(TEAM_WORKSPACES),
    seats: z.array(TeamSeatInput).min(1).max(TEAM_SEATS_MAX),
  })
  .strict()
  .refine((t) => t.seats.filter((s) => s.role === 'leader').length === 1, {
    path: ['seats'],
    message: 'Name exactly one leader seat',
  })
  .refine((t) => new Set(t.seats.map((s) => s.assignmentKey)).size === t.seats.length, {
    path: ['seats'],
    message: 'Each assignment takes one seat',
  })
  .meta({ id: 'TeamCreate' });
export type TeamCreate = z.infer<typeof TeamCreate>;

/** `PATCH /v1/teams/{teamId}` (If-Match: roster revision): rename or close. */
export const TeamUpdate = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    status: z.literal('closed').optional(),
  })
  .strict()
  .refine((t) => t.name !== undefined || t.status !== undefined, 'Expected name or status')
  .meta({ id: 'TeamUpdate' });
export type TeamUpdate = z.infer<typeof TeamUpdate>;

/** `POST /v1/teams/{teamId}/seats` (If-Match: roster revision): add a member seat. */
export const TeamSeatAdd = z
  .object({ assignmentKey: PlanTaskKey, agentId: Uuid })
  .strict()
  .meta({ id: 'TeamSeatAdd' });
export type TeamSeatAdd = z.infer<typeof TeamSeatAdd>;

/**
 * `PATCH /v1/teams/{teamId}/seats/{seatId}` (If-Match: roster revision): re-assign the employee
 * (starts the next reasoning generation), promote to leader, or remove (on its own).
 */
export const TeamSeatUpdate = z
  .object({
    agentId: Uuid.optional(),
    role: z.literal('leader').optional(),
    removed: z.literal(true).optional(),
  })
  .strict()
  .refine(
    (u) => u.agentId !== undefined || u.role !== undefined || u.removed !== undefined,
    'Expected agentId, role or removed',
  )
  .refine((u) => !u.removed || (u.agentId === undefined && u.role === undefined), {
    path: ['removed'],
    message: 'Remove a seat on its own',
  })
  .meta({ id: 'TeamSeatUpdate' });
export type TeamSeatUpdate = z.infer<typeof TeamSeatUpdate>;

/** `POST /v1/teams/{teamId}/seats/{seatId}/controls` (If-Match: the seat's version). */
export const TeamSeatControl = z
  .object({
    kind: z.enum(TEAM_SEAT_CONTROLS),
    clientRequestId: ClientRequestId,
    note: z.string().trim().min(1).max(1000).optional(),
  })
  .strict()
  .meta({ id: 'TeamSeatControl' });
export type TeamSeatControl = z.infer<typeof TeamSeatControl>;

export const TeamQuery = z.object({ draftId: Uuid.optional() }).strict().meta({ id: 'TeamQuery' });

const ByAt = z.object({ by: Uuid, at: Timestamp }).strict();

export const TeamSeat = z
  .object({
    id: Uuid,
    teamId: Uuid,
    /** Changes on every seat change; send it as `If-Match` with a control. */
    version: z.number().int().positive(),
    assignment: z
      .object({
        key: PlanTaskKey,
        taskId: Uuid,
        title: z.string().nullable(),
        state: z.string().nullable(),
      })
      .strict(),
    employee: z.object({ id: Uuid, name: z.string().nullable() }).strict(),
    role: z.enum(TEAM_SEAT_ROLES),
    state: z.enum(TEAM_SEAT_STATES),
    reasoningGeneration: z.number().int().positive(),
    generationStartedAt: Timestamp,
    execution: z.enum(TEAM_SEAT_EXECUTIONS),
    /** The seat's latest implementing run in its current generation. */
    run: z
      .object({ id: Uuid, state: z.string().nullable(), createdAt: Timestamp.nullable() })
      .strict()
      .nullable(),
    /** The current run's last recorded event; null when it has recorded none. */
    heartbeatAt: Timestamp.nullable(),
    pause: ByAt.nullable(),
    removal: ByAt.nullable(),
    lastControl: z
      .object({ kind: z.enum(TEAM_SEAT_CONTROLS), by: Uuid, at: Timestamp })
      .strict()
      .nullable(),
    /** Only for a current steward of the seat's assignment: delivered, unacknowledged mail. */
    mailbox: z
      .object({ unacknowledged: z.number().int().min(0) })
      .strict()
      .nullable(),
    /** Pending approval requests of the seat's runs the reader may decide. */
    approvals: z.object({ eligible: z.number().int().min(0) }).strict(),
    delegation: z
      .object({
        asChild: z
          .object({ id: Uuid, status: z.string(), leaderKey: PlanTaskKey })
          .strict()
          .nullable(),
        leading: z.number().int().min(0),
      })
      .strict(),
    /** What a reset retains: runs of the assignment, mail (stewards only) and control receipts. */
    history: z
      .object({
        runs: z.number().int().min(0),
        messages: z.number().int().min(0).nullable(),
        receipts: z.number().int().min(0),
      })
      .strict(),
    createdAt: Timestamp,
    allowedControls: z.array(z.enum(TEAM_SEAT_CONTROLS)),
    viewer: z.object({ steward: z.boolean() }).strict(),
  })
  .strict()
  .meta({ id: 'TeamSeat' });
export type TeamSeat = z.infer<typeof TeamSeat>;

/** An independent aggregate decision (17b) with its pinned selection. */
export const TeamAggregate = z
  .object({
    id: Uuid,
    leaderKey: PlanTaskKey,
    decision: z.enum(['accepted', 'returned']),
    reviewerId: Uuid,
    createdAt: Timestamp,
    criteria: z.array(z.object({ criterion: z.string(), met: z.boolean() }).strict()),
    selection: z.array(
      z
        .object({
          resultId: Uuid,
          digest: z.string(),
          path: z.string(),
          childKey: PlanTaskKey,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'TeamAggregate' });
export type TeamAggregate = z.infer<typeof TeamAggregate>;

export const Team = z
  .object({
    id: Uuid,
    objectiveId: Uuid,
    draftId: Uuid,
    project: z.object({ id: Uuid, name: z.string() }).strict(),
    name: z.string(),
    workspace: z.enum(TEAM_WORKSPACES),
    status: z.enum(['active', 'closed']),
    /** Changes on every roster edit; send it as `If-Match`. */
    rosterRevision: z.number().int().positive(),
    clientRequestId: ClientRequestId,
    createdBy: Uuid,
    createdAt: Timestamp,
    closed: ByAt.nullable(),
    seats: z.array(TeamSeat),
    aggregates: z.array(TeamAggregate),
    viewer: z.object({ canEditRoster: z.boolean(), canClose: z.boolean() }).strict(),
  })
  .strict()
  .meta({ id: 'Team' });
export type Team = z.infer<typeof Team>;

export const TeamList = z
  .object({
    objectiveId: Uuid,
    /** The applied plan read (the named one, or the latest); null when none was applied. */
    draftId: Uuid.nullable(),
    teams: z.array(Team),
    viewer: z.object({ canCreate: z.boolean() }).strict(),
  })
  .strict()
  .meta({ id: 'TeamList' });
export type TeamList = z.infer<typeof TeamList>;

export const TeamSeatControlReceipt = z
  .object({
    id: Uuid,
    teamId: Uuid,
    seatId: Uuid,
    kind: z.enum(TEAM_SEAT_CONTROLS),
    clientRequestId: ClientRequestId,
    generationBefore: z.number().int().positive(),
    generationAfter: z.number().int().positive(),
    /** A run a wake or reset fenced. */
    supersededRunId: Uuid.nullable(),
    /** The run a wake or retry started. */
    startedRunId: Uuid.nullable(),
    note: z.string().nullable(),
    requestedBy: Uuid,
    createdAt: Timestamp,
    seat: TeamSeat,
  })
  .strict()
  .meta({ id: 'TeamSeatControlReceipt' });
export type TeamSeatControlReceipt = z.infer<typeof TeamSeatControlReceipt>;
