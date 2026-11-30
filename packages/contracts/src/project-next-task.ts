import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { RunLimits, RunReadinessReason, TaskState } from './runtime.js';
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

/**
 * ADR-0187: continue the Next task's employee check ("Check more employees"). ADR-0191:
 * `find=employee` asks for the employee check of a chosen task that names no repository ("Find
 * an employee for this task"); a continuation (`cursor`) of that check implies it. On a task
 * naming a repository of another project's application it is 409
 * `next_task_repository_outside_project`; on a coding task it changes nothing.
 */
export const ProjectNextTaskQuery = z
  .object({
    cursor: z.string().min(1).max(4096).optional(),
    find: z.literal('employee').optional(),
  })
  .strict()
  .meta({ id: 'ProjectNextTaskQuery' });

/**
 * ADR-0191: an employee who could run a chosen task that names no repository, as the ordinary
 * run preview judges it: the private worker pool (null: the platform worker), the routes the
 * policy allows in order, the effective tools and the limits the run would get.
 */
export const RepositoryFreePair = z
  .object({
    task: z.object({ id: Uuid, title: z.string(), version: Version }).strict(),
    agent: z.object({ id: Uuid, name: z.string() }).strict(),
    workerPool: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    modelRoutes: z.array(z.string()),
    effectiveTools: z.array(z.string()),
    limits: RunLimits,
    policyVersion: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'RepositoryFreePair' });

/**
 * ADR-0182: what the chosen task needs now, judged by the authoritative run preview exactly as
 * "Find runnable work" judges a pair (ADR-0152), over the company's employees who can change
 * code (the assignee first). `runnable`: `match` passed the preview. `blocked`: `best` has the
 * fewest blockers, with the control that resolves the first. `authorized`: an active run
 * authorization starts the task itself when its dependencies clear (its own rules apply, so no
 * preview is offered). `not_coding`: the task names no repository of the project.
 * `no_coding_employee`: no active employee has workspace_write and a model route. Reading
 * starts, authorizes and reserves nothing.
 *
 * ADR-0191: `not_coding` is a task naming no repository at all; `employee` offers, and once asked
 * (`find=employee`) holds, the employee check over the company's active employees with a model
 * route (any tools). `repository_outside_project`: the task names a repository of another
 * project's application; it is neither a coding task of this project nor repository-free.
 */
export const ProjectNextTaskReadiness = z
  .object({
    kind: z.enum([
      'runnable',
      'blocked',
      'authorized',
      'not_coding',
      'no_coding_employee',
      'repository_outside_project',
    ]),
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
    /**
     * ADR-0191: the repository-free employee check (`kind: not_coding` only). `searched` false:
     * only offered (`findLabel`). Searched: `match` passed the preview, with the start that opens
     * its run preview; else `best` has the fewest blockers and the control resolving the first;
     * both null: no candidate (`candidates` 0) or none judged within the bound. The scan fields
     * above (`judged`, `cursor`, ...) describe this check. Reading starts nothing.
     */
    employee: z
      .object({
        searched: z.boolean(),
        findLabel: z.string(),
        match: RepositoryFreePair.extend({ startPermitted: z.boolean(), startLabel: z.string() })
          .strict()
          .nullable(),
        best: RepositoryFreePair.extend({
          blockers: z.array(RunReadinessReason),
          remedy: CodingSetupStep.shape.nextAction,
        })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable()
      .optional(),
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
