import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * ADR-0192: a person named as a task's coordinator, the one who agreed to move it forward. A
 * coordinator suspended after taking a task stays named (`state: 'suspended'`) until someone
 * replaces them; `you` marks the reader.
 */
export const TaskCoordinatorPerson = z
  .object({
    id: Uuid,
    name: z.string(),
    you: z.boolean(),
    state: z.enum(['active', 'suspended']),
  })
  .strict()
  .meta({ id: 'TaskCoordinatorPerson' });

/**
 * ADR-0192: `PUT /v1/tasks/{taskId}/coordinator`. Take responsibility (the caller's own id) or
 * hand off (another member's id). Compare-and-set with If-Match: the coordination revision read
 * (`TaskCoordinator.revision`, `"0"` while the task is unclaimed), never the task's version.
 * The recipient is an active owner, admin or member of the tenant; the task is open.
 */
export const TaskCoordinatorUpdate = z
  .object({ coordinatorId: Uuid })
  .strict()
  .meta({ id: 'TaskCoordinatorUpdate' });

/** ADR-0192: one assignment: who, the coordinator before, who assigned it and when. */
export const TaskCoordinatorAssignment = z
  .object({
    revision: Version,
    coordinator: TaskCoordinatorPerson,
    previous: TaskCoordinatorPerson.nullable(),
    assignedBy: TaskCoordinatorPerson,
    assignedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TaskCoordinatorAssignment' });

/**
 * ADR-0192: `GET /v1/tasks/{taskId}/coordinator`. `revision` 0 and `coordinator` null: nobody
 * has taken the task (every task that predates coordination). `history` is the latest 20
 * assignments, newest first. `candidates` are the active owners, admins and members a hand-off
 * may name (not the current coordinator), offered only while the task is open and the reader may
 * change it. Coordination is separate from the task: it changes neither the task's version, its
 * assignee, its reviewer, its runs nor its run authorizations.
 */
export const TaskCoordinator = z
  .object({
    taskId: Uuid,
    projectId: Uuid,
    revision: z.number().int().min(0),
    coordinator: TaskCoordinatorPerson.nullable(),
    assignedBy: TaskCoordinatorPerson.nullable(),
    assignedAt: Timestamp.nullable(),
    history: z.array(TaskCoordinatorAssignment).max(20),
    /** False once the task is accepted or cancelled: the last coordinator stays on record. */
    open: z.boolean(),
    changePermitted: z.boolean(),
    changeLabel: z.string(),
    candidates: z.array(z.object({ id: Uuid, name: z.string() }).strict()),
  })
  .strict()
  .meta({ id: 'TaskCoordinator' });

/** ADR-0192: the Active view's coordinator filter: the caller's own tasks, or nobody's. */
export const TaskCoordinatorFilter = z.enum(['mine', 'unclaimed']);
