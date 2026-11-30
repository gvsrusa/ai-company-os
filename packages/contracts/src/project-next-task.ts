import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { RunReadinessReason, TaskState } from './runtime.js';
import { RunnableWorkPair } from './runnable-work.js';
import { CodingSetupStep } from './work.js';

/**
 * ADR-0182: choose (a task id) or clear (null) the project's Next task. Compare-and-set with
 * If-Match: the stored choice's version, `"0"` while the project has never had one. The task must
 * be an open task (not accepted or cancelled) of this very project.
 */
export const ProjectNextTaskUpdate = z
  .object({ taskId: Uuid.nullable() })
  .strict()
  .meta({ id: 'ProjectNextTaskUpdate' });

/** ADR-0187: continue the Next task's employee check ("Check more employees"). */
export const ProjectNextTaskQuery = z
  .object({ cursor: z.string().min(1).max(4096).optional() })
  .strict()
  .meta({ id: 'ProjectNextTaskQuery' });

/**
 * ADR-0182: what the chosen task needs now, judged by the authoritative run preview exactly as
 * "Find runnable work" judges a pair (ADR-0152), over the company's employees who can change
 * code (the assignee first). `runnable`: `match` passed the preview. `blocked`: `best` has the
 * fewest blockers, with the control that resolves the first. `authorized`: an active run
 * authorization starts the task itself when its dependencies clear (its own rules apply, so no
 * preview is offered). `not_coding`: the task names no repository of the project.
 * `no_coding_employee`: no active employee has workspace_write and a model route. Reading
 * starts, authorizes and reserves nothing.
 */
export const ProjectNextTaskReadiness = z
  .object({
    kind: z.enum(['runnable', 'blocked', 'authorized', 'not_coding', 'no_coding_employee']),
    match: RunnableWorkPair.extend({
      startPermitted: z.boolean(),
      startLabel: z.string(),
    })
      .strict()
      .nullable(),
    best: RunnableWorkPair.extend({
      blockers: z.array(RunReadinessReason),
      remedy: CodingSetupStep.shape.nextAction,
    })
      .strict()
      .nullable(),
    /** Employees judged for the task, and whether every candidate employee was. */
    judged: z.number().int().nonnegative(),
    candidates: z.number().int().nonnegative(),
    complete: z.boolean(),
    /**
     * ADR-0187: "Check more employees". A signed position (`?cursor=`) bound to the reader, the
     * project, the chosen task, the choice's version and the scan's fingerprint; null once an
     * employee can start it or every candidate was judged. `continued`: this answer continues
     * an earlier page; `restarted`: the continuation no longer matched (the choice, an employee
     * or the policy changed), so this is a fresh check of the current choice. `recovered`:
     * employees an earlier page ruled out whose blocker cleared (a pool came online).
     * Optional so a client reads a server from before ADR-0187.
     */
    cursor: z.string().nullable().optional(),
    continued: z.boolean().optional(),
    restarted: z.boolean().optional(),
    recovered: z.array(z.object({ id: Uuid, name: z.string() }).strict()).optional(),
  })
  .strict()
  .meta({ id: 'ProjectNextTaskReadiness' });

/**
 * ADR-0182: a project's Next task, the one task its people chose to do next. Kept apart from the
 * task (choosing never changes the task or its version, so a run authorization stays valid) and
 * cleared in the same transaction as the task's acceptance or cancellation (`clearedBy`).
 * `version` is the compare-and-set token, 0 while none was ever chosen.
 */
export const ProjectNextTask = z
  .object({
    projectId: Uuid,
    companyId: Uuid,
    version: z.number().int().nonnegative(),
    task: z
      .object({ id: Uuid, title: z.string(), state: TaskState, version: Version })
      .strict()
      .nullable(),
    /** Who last chose or cleared it; null while none was ever chosen. */
    updatedBy: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    updatedAt: Timestamp.nullable(),
    /** The last choice was cleared because its task was accepted or cancelled. */
    clearedBy: z.enum(['accepted', 'cancelled']).nullable(),
    /** Whether the caller may choose or clear it; otherwise `chooseLabel` says who can. */
    choosePermitted: z.boolean(),
    chooseLabel: z.string(),
    readiness: ProjectNextTaskReadiness.nullable(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ProjectNextTask' });
