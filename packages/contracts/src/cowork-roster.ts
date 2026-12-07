import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { AgentStatus } from './runtime.js';

/**
 * Cowork company roster (docs/design/cowork/DECISIONS.md §4 "02"; reuses ADR-0216):
 * `GET /v1/companies/{companyId}/cowork/roster`. Each AI employee of the company with three
 * separate facts observed in one read: runs queued or running (working now), review waits its
 * finished work put on a person (waiting for a person), and whether it may plan or start new
 * work (eligible to start). Counts are exact; `runs` and `waits` are the latest source records
 * (at most COWORK_ROSTER_SOURCES each). Only the company's projects the caller can read (and only
 * `projectId` when given) contribute counts, titles or waits.
 */

/** Source records returned per employee and kind; the counts cover all of them. */
export const COWORK_ROSTER_SOURCES = 5;

export const CoworkRosterQuery = z
  .object({
    /** Narrow every count to this project of the company; adds its spend limit to eligibility. */
    projectId: Uuid.optional(),
    /** From `nextCursor`; bound to the caller, tenant, company, `projectId` and the order. */
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
  .meta({ id: 'CoworkRosterQuery' });
export type CoworkRosterQuery = z.infer<typeof CoworkRosterQuery>;

/**
 * Why an employee may not plan or start work now, by the planner's rules for the scope assessed
 * (status, worker pool, model routes against the execution policy, project spend limit).
 */
export const COWORK_ROSTER_INELIGIBLE = [
  'paused',
  'retired',
  'pools_disabled',
  'pool_revoked',
  'pool_offline',
  'pool_outdated',
  'model_not_allowed',
  /** Project scope only: the monthly limit is used up and every allowed route is paid. */
  'spend_limit_used_up',
] as const;

const EligibilityScope = {
  /** `company`: assessed without a project (no spend limit); `project`: for `projectId`. */
  scope: z.enum(['company', 'project']),
  projectId: Uuid.nullable(),
};
export const CoworkRosterEligibility = z
  .discriminatedUnion('state', [
    z.object({ state: z.literal('eligible'), ...EligibilityScope }).strict(),
    z
      .object({
        state: z.literal('ineligible'),
        ...EligibilityScope,
        reason: z.enum(COWORK_ROSTER_INELIGIBLE),
        detail: z.string().min(1),
      })
      .strict(),
  ])
  .refine((e) => (e.scope === 'project') === (e.projectId !== null), {
    message: 'a project-scoped assessment names its project, a company one none',
  })
  .meta({ id: 'CoworkRosterEligibility' });
export type CoworkRosterEligibility = z.infer<typeof CoworkRosterEligibility>;

/** A run of the employee that is queued or running now. */
export const CoworkRosterRun = z
  .object({
    runId: Uuid,
    state: z.enum(['queued', 'running']),
    taskId: Uuid,
    taskTitle: z.string(),
    projectId: Uuid,
    projectName: z.string(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CoworkRosterRun' });
export type CoworkRosterRun = z.infer<typeof CoworkRosterRun>;

/**
 * A person's decision the employee waits on: a task its run put in review (the current review
 * episode `reviewId`, the task transition into review written by `runId`).
 */
export const CoworkRosterWait = z
  .object({
    kind: z.literal('task_review'),
    taskId: Uuid,
    taskTitle: z.string(),
    projectId: Uuid,
    projectName: z.string(),
    runId: Uuid.nullable(),
    reviewId: Uuid,
    since: Timestamp,
  })
  .strict()
  .meta({ id: 'CoworkRosterWait' });
export type CoworkRosterWait = z.infer<typeof CoworkRosterWait>;

const Count = z.number().int().min(0);
export const CoworkRosterEntry = z
  .object({
    agentId: Uuid,
    name: z.string(),
    roleTitle: z.string(),
    /** The employee's own status; a paused employee can still have a run in flight. */
    status: AgentStatus,
    /** The preferred model route (first configured). */
    modelRoute: z.string().nullable(),
    execution: z.enum(['platform', 'pool']),
    queued: Count,
    running: Count,
    /** Review episodes waiting for a person. */
    waiting: Count,
    runs: z.array(CoworkRosterRun).max(COWORK_ROSTER_SOURCES),
    waits: z.array(CoworkRosterWait).max(COWORK_ROSTER_SOURCES),
    eligibility: CoworkRosterEligibility,
  })
  .strict()
  .refine((e) => e.runs.length <= e.queued + e.running && e.waits.length <= e.waiting, {
    message: 'source records never exceed their counts',
  })
  .meta({ id: 'CoworkRosterEntry' });
export type CoworkRosterEntry = z.infer<typeof CoworkRosterEntry>;

export const CoworkRosterPage = z
  .object({
    companyId: Uuid,
    projectId: Uuid.nullable(),
    /** When the facts were read (the read's transaction time). */
    observedAt: Timestamp,
    /** Ordered by name, then id. */
    items: z.array(CoworkRosterEntry),
    nextCursor: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'CoworkRosterPage' });
export type CoworkRosterPage = z.infer<typeof CoworkRosterPage>;
