import { z } from 'zod';
import { pageOf, Timestamp, Uuid } from './common.js';
import { TaskState } from './runtime.js';

// ------------------------------------------------------------------ dependency picker (ORG-003)
/**
 * Search for tasks a task may wait for (ADR-0100). The company is the source task's own; `q`
 * matches every word of a title, or is one exact task id. A cursor is bound to the source task
 * and the query it came from.
 */
export const TaskDependencyCandidateQuery = z
  .object({
    q: z.string().trim().max(200).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
  .meta({ id: 'TaskDependencyCandidateQuery' });

/** A task of the same company, in any of its projects, that the source task could wait for. */
export const TaskDependencyCandidate = z
  .object({
    id: Uuid,
    title: z.string(),
    state: TaskState,
    /** Tells two tasks with one title apart. */
    projectId: Uuid,
    projectName: z.string(),
    /** True when the task is in the source task's own project. */
    sameProject: z.boolean(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TaskDependencyCandidate' });

/**
 * Newest first; `nextCursor` loads older candidates. Excluded: the source task, tasks it already
 * waits for, and tasks that already wait for it (directly or through others), which would close a
 * cycle. Adding still goes through the dependency command, which re-checks all of it.
 */
export const TaskDependencyCandidatePage = pageOf(TaskDependencyCandidate).meta({
  id: 'TaskDependencyCandidatePage',
});
