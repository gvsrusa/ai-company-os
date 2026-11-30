import { z } from 'zod';
import { ListQuery } from './common.js';
import { TaskState } from './runtime.js';
import { TaskCoordinatorFilter } from './task-coordinator.js';

/**
 * ADR-0144: the project's open work, in the order people should look at it: failed and blocked
 * first, then waiting for review, running, ready and proposed. The Tasks tab, its state counts and
 * the API's Active view share this one list, so a count and the rows under it never disagree.
 */
export const ACTIVE_TASK_STATES = [
  'failed',
  'blocked',
  'in_review',
  'running',
  'ready',
  'proposed',
] as const satisfies readonly z.infer<typeof TaskState>[];
/** Closed work: accepted or cancelled. Every task state is in exactly one of the two lists. */
export const FINISHED_TASK_STATES = ['accepted', 'cancelled'] as const satisfies readonly z.infer<
  typeof TaskState
>[];

/**
 * `created` (default): every task, oldest created first (the original listing). `active`: the
 * active states, ordered by `ACTIVE_TASK_STATES`, then most recently updated, then id.
 * `finished`: accepted and cancelled, most recently updated first, then id.
 */
export const TaskListView = z.enum(['created', 'active', 'finished']);

/**
 * ADR-0144: `GET /v1/projects/{projectId}/tasks`. `state` narrows the `active` or `finished`
 * view to one of its own states, before the page limit. The cursor is bound to the tenant, the
 * project, the view and the state, so it is refused anywhere else.
 */
export const TaskListQuery = ListQuery.extend({
  view: TaskListView.default('created'),
  state: TaskState.optional(),
  /**
   * ADR-0192: `mine` (the caller coordinates it) or `unclaimed` (nobody does), on the active view
   * only, before the page limit; the cursor is bound to it too.
   */
  coordinator: TaskCoordinatorFilter.optional(),
})
  .strict()
  .superRefine((q, ctx) => {
    if (q.coordinator !== undefined && q.view !== 'active')
      ctx.addIssue({
        code: 'custom',
        path: ['coordinator'],
        message: 'coordinator filters the active view only',
      });
    if (q.state === undefined) return;
    const allowed: readonly string[] =
      q.view === 'active' ? ACTIVE_TASK_STATES : q.view === 'finished' ? FINISHED_TASK_STATES : [];
    if (!allowed.includes(q.state))
      ctx.addIssue({
        code: 'custom',
        path: ['state'],
        message:
          q.view === 'created'
            ? 'state filters the active or finished view only'
            : `state must be one of the ${q.view} view's states`,
      });
  })
  .meta({ id: 'TaskListQuery' });
export type TaskListQuery = z.infer<typeof TaskListQuery>;
