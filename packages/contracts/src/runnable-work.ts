import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { RunReadinessReason } from './runtime.js';
import { CodingSetupStep } from './work.js';

/** ADR-0152: `?cursor=` continues the scan ("Check more pairs") from where it stopped. */
export const RunnableWorkQuery = z
  .object({ cursor: z.string().min(1).max(4096).optional() })
  .strict()
  .meta({ id: 'RunnableWorkQuery' });

/** A ready coding task of the project and an AI employee of its company, as previewed. */
export const RunnableWorkPair = z
  .object({
    task: z.object({ id: Uuid, title: z.string(), version: Version }).strict(),
    agent: z.object({ id: Uuid, name: z.string() }).strict(),
    /** The repository the task names now; the start sends it back (ADR-0114). */
    repository: z.object({ id: Uuid, name: z.string() }).strict(),
    /** The private worker pool the employee runs on; null on the platform worker. */
    workerPool: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    modelRoutes: z.array(z.string()),
    effectiveTools: z.array(z.string()),
  })
  .strict()
  .meta({ id: 'RunnableWorkPair' });

/**
 * ADR-0152: "Find runnable work" on the project Tasks tab, after (or whatever) the first
 * deliverable. The first-run pair scan (ADR-0098, ADR-0106) and the authoritative run preview,
 * over the project's ready coding tasks only (state ready, naming one of the project's
 * repositories, no active run authorization) and the company's active employees who can change
 * code. `runnable`: `match` passed the preview. `blocked`: no pair judged so far passed; `best` is
 * the one with the fewest blockers, with the control that resolves its first one. `none`: there
 * is nothing to scan (`emptyReason`). `scan.complete` false with a `cursor` means more pairs
 * remain to check; true means every pair was judged. Reading or continuing the scan starts,
 * authorizes and reserves nothing; the start endpoint re-checks the task and employee on submit.
 */
export const RunnableWork = z
  .object({
    projectId: Uuid,
    companyId: Uuid,
    outcome: z.enum(['runnable', 'blocked', 'none']),
    match: RunnableWorkPair.extend({
      /** Whether the caller may start a run; otherwise `startLabel` says who can. */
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
    emptyReason: z.enum(['no_repository', 'no_ready_task', 'no_coding_employee']).nullable(),
    /** Ready tasks naming a repository of the project, scanned or not. */
    readyCodingTasks: z.number().int().nonnegative(),
    /**
     * Ready coding tasks left out because an active run authorization starts them itself
     * (ADR-0056); at most 20 named.
     */
    authorized: z.array(z.object({ id: Uuid, title: z.string() }).strict()),
    scan: z
      .object({
        candidates: z.number().int().nonnegative(),
        /** Pairs judged so far in this scan (a preview, or ruled out by a blocker seen). */
        judged: z.number().int().nonnegative(),
        /** Previews run so far in this scan, this page included. */
        checked: z.number().int().nonnegative(),
        /** Previews run for this answer. */
        evaluated: z.number().int().nonnegative(),
        complete: z.boolean(),
        continued: z.boolean(),
        /** The continuation no longer matched the candidates, so this is a fresh scan. */
        restarted: z.boolean(),
        /**
         * ADR-0182: employees an earlier page ruled out whose pair was previewed again before the
         * skip was relied on (counted in `evaluated`).
         */
        rechecked: z.number().int().nonnegative(),
        /**
         * ADR-0182: of those, the employees whose blocker cleared since (a pool came online): the
         * pairs skipped for them were checked again.
         */
        recovered: z.array(z.object({ id: Uuid, name: z.string() }).strict()),
        /** Signed position bound to tenant and project; null when found or exhausted. */
        cursor: z.string().nullable(),
      })
      .strict(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunnableWork' });
