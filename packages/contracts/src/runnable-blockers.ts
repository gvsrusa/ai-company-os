import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { RunnableWorkPair } from './runnable-work.js';
import { RunReadinessReason } from './runtime.js';
import { BlockerImpactItem, CodingSetupStep } from './work.js';

/** ADR-0165: `?cursor=` continues the scan ("Check more tasks") from where it stopped. */
export const RunnableBlockersQuery = z
  .object({ cursor: z.string().min(1).max(4096).optional() })
  .strict()
  .meta({ id: 'RunnableBlockersQuery' });

/** What clearing the task would free, as the company blocker view counts it (WORK-001). */
const Impact = {
  projectId: Uuid,
  projectName: z.string(),
  /** Open tasks for which this task is the only open dependency left. */
  soleBlockerTasks: BlockerImpactItem.shape.soleBlockerTasks,
  /** Up to 50 of those tasks. */
  soleBlocker: BlockerImpactItem.shape.soleBlocker,
  /** Open tasks that wait on it directly. */
  directTasks: BlockerImpactItem.shape.directTasks,
  /** Distinct open tasks held up, directly or through task dependencies. */
  downstreamTasks: BlockerImpactItem.shape.downstreamTasks,
  /** The traversal stopped at a bound: counts are lower bounds. */
  partial: z.boolean(),
};

/**
 * ADR-0165: "Find runnable blockers" on the company blocker view. The open tasks other tasks wait
 * on (blocker impact, with capability-request ownership of dependency edges) intersected with the
 * runnable-work rules (ADR-0152: state ready, naming a repository of an application its project
 * owns, no active run authorization) and the authoritative run preview of an employee who can
 * change code. Ranked by sole-blocker count, then distinct downstream tasks. The same bounded
 * pair scan and signed continuation as the runnable-work finder; `partial` when the dependency
 * graph or the scan hit a bound. Reading starts, authorizes and reserves nothing.
 */
export const RunnableBlockers = z
  .object({
    companyId: Uuid,
    /** Runnable blocker tasks found on this page, highest impact first. */
    items: z.array(
      RunnableWorkPair.extend({
        ...Impact,
        /** Whether the caller may start a run; otherwise `startLabel` says who can. */
        startPermitted: z.boolean(),
        startLabel: z.string(),
      }).strict(),
    ),
    /** When nothing on this page can start: the blocked candidate with the fewest blockers. */
    closest: RunnableWorkPair.extend({
      ...Impact,
      blockers: z.array(RunReadinessReason),
      remedy: CodingSetupStep.shape.nextAction,
    })
      .strict()
      .nullable(),
    emptyReason: z
      .enum(['no_blocking_task', 'no_ready_coding_blocker', 'no_coding_employee'])
      .nullable(),
    /** Open tasks other open tasks wait on (task blockers of the blocker view). */
    blockingTasks: z.number().int().nonnegative(),
    /** Of those, ready tasks naming a repository of their project, scanned or not. */
    readyCodingBlockers: z.number().int().nonnegative(),
    /** Ready coding blockers left out: an active run authorization starts them (ADR-0056). */
    authorized: z.array(z.object({ id: Uuid, title: z.string() }).strict()),
    scan: z
      .object({
        candidates: z.number().int().nonnegative(),
        judged: z.number().int().nonnegative(),
        checked: z.number().int().nonnegative(),
        evaluated: z.number().int().nonnegative(),
        complete: z.boolean(),
        continued: z.boolean(),
        restarted: z.boolean(),
        /** Signed position bound to tenant and company; null when every pair was judged. */
        cursor: z.string().nullable(),
      })
      .strict(),
    /** The dependency graph read hit a bound: impact counts are lower bounds. */
    graphPartial: z.boolean(),
    /** The ranking is partial: the graph hit a bound, or tasks remain to check. */
    partial: z.boolean(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunnableBlockers' });
