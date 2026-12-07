import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES } from '@aicos/domain';
import { Timestamp, Uuid, Version } from './common.js';
import { RunEventPlace, TaskState } from './runtime.js';
import { ACTIVE_TASK_STATES, FINISHED_TASK_STATES, TaskListView } from './task-list.js';

/**
 * Cowork work inbox (docs/design/cowork/DECISIONS.md §4, 03): `GET
 * /v1/companies/{companyId}/cowork/work`. The company's tasks in the views the project Tasks tab
 * already uses (ADR-0144), across the company's projects, read as the caller. Nothing is stored for
 * it; every field is read from the task, its transitions, its latest run and that run's events.
 */

/** The inbox's views: open work (default) or closed work. `created` stays a project-list view. */
export const CoworkWorkView = TaskListView.exclude(['created']);

export const CoworkWorkQuery = z
  .object({
    view: CoworkWorkView.default('active'),
    /** One of the view's own states, applied before ordering, counting and the page limit. */
    state: TaskState.optional(),
    /** One project of the company, applied before ordering, counting and the page limit. */
    project: Uuid.optional(),
    /** From `nextCursor`; bound to the caller, tenant, company, view, state and project. */
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
  .superRefine((q, ctx) => {
    if (q.state === undefined) return;
    const allowed: readonly string[] =
      q.view === 'finished' ? FINISHED_TASK_STATES : ACTIVE_TASK_STATES;
    if (!allowed.includes(q.state))
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message: `state must be one of the ${q.view} view's states`,
      });
  })
  .meta({ id: 'CoworkWorkQuery' });
export type CoworkWorkQuery = z.infer<typeof CoworkWorkQuery>;

const ActorType = z.enum(['human', 'agent', 'service']);

export const CoworkWorkItem = z
  .object({
    task: z
      .object({
        id: Uuid,
        title: z.string(),
        state: TaskState,
        version: Version,
        createdAt: Timestamp,
        updatedAt: Timestamp,
      })
      .strict(),
    project: z.object({ id: Uuid, name: z.string() }).strict(),
    /** The AI employee the task is assigned to; null when nobody is. */
    assignee: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    /** The named reviewer, when one was named. */
    reviewerUserId: Uuid.nullable(),
    /**
     * The latest recorded transition into the task's current state (an acceptance, a move into
     * review…): who made it and when. Null when the task was created in that state and never left
     * it, so the inbox claims no transition that was not recorded.
     */
    entered: z
      .object({ transitionId: Uuid, at: Timestamp, actorType: ActorType, actorId: Uuid })
      .strict()
      .nullable(),
    /** The task's most recently queued run, or null when it never had one. */
    latestRun: z
      .object({
        id: Uuid,
        agent: z.object({ id: Uuid, name: z.string() }).strict(),
        state: z.enum(RUN_STATES),
        /** `completed_unverified` finished but is not an acceptance. */
        outcome: z.enum(RUN_OUTCOMES).nullable(),
        queuedAt: Timestamp,
        /**
         * The run's first recorded RUN_STARTED event and where it sits in the run timeline; null
         * when no start was recorded (a queued run, or one that failed before starting).
         */
        started: z.object({ at: Timestamp, place: RunEventPlace }).strict().nullable(),
        endedAt: Timestamp.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'CoworkWorkItem' });

/**
 * One page, in the view's state order (ADR-0144), then most recently updated, then id. `counts`
 * covers every page of the same query (each listed state, zero included), so a group heading's
 * count and its rows never disagree once the last page is read.
 */
export const CoworkWorkPage = z
  .object({
    items: z.array(CoworkWorkItem),
    counts: z.array(z.object({ state: TaskState, count: z.number().int().min(0) }).strict()),
    nextCursor: z.string().nullable(),
    /** When the server read the page. */
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CoworkWorkPage' });
