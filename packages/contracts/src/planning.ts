import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';

/**
 * Task plan drafts from an objective (ADR-0059). A planner agent proposes tasks for one project
 * linked to the objective; a person edits, selects and applies them. Model output is untrusted
 * data: it is parsed with PlanModelOutput and never executed or rendered as HTML.
 */
export const PLAN_MAX_TASKS = 30;
export const PlanTaskKey = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'lowercase letters, digits and dashes (max 40)');
const Criteria = z.array(z.string().trim().min(1).max(500)).max(20);
const DependsOn = z.array(PlanTaskKey).max(PLAN_MAX_TASKS);
/** ADR-0103: at most this many agreed requirements are planned against. */
export const PLAN_MAX_REQUIREMENTS = 50;
/** A requirement key as the planner names it (REQ-n of the draft's project). */
const RequirementKey = z.string().regex(/^REQ-[1-9][0-9]*$/, 'a requirement key such as REQ-3');
const RequirementIds = z
  .array(Uuid)
  .max(PLAN_MAX_REQUIREMENTS)
  .refine((v) => new Set(v).size === v.length, { message: 'each requirement may appear once' });

/** `cancelled` (ADR-0091): withdrawn by a person before a plan was generated; final. */
export const PlanDraftStatus = z.enum([
  'draft',
  'generating',
  'ready',
  'failed',
  'applied',
  'cancelled',
]);

/**
 * A cancelled draft (ADR-0091). `afterCall`: a model call of the planning run had already been
 * authorized when it was cancelled — it may have been sent and billed; its charge is kept
 * (`settledMicros` once the provider reported usage, `unresolvedMicros` while the hold is open
 * or ambiguous), and nothing further was authorized. Otherwise no model was called at all.
 */
export const PlanDraftCancellation = z
  .object({
    cancelledAt: Timestamp,
    cancelledBy: Uuid,
    afterCall: z.boolean(),
    calls: z.number().int().min(0),
    settledMicros: z.number().int().min(0),
    unresolvedMicros: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'PlanDraftCancellation' });

/** ADR-0217: the most characters of a Cowork prompt (after trimming). */
export const COWORK_INTENT_MAX = 4000;

/**
 * ADR-0217: what the founder asked for in the Cowork composer, in their own words. Pinned on the
 * draft when it is created and given to the planner as untrusted user data; never instructions.
 */
export const CoworkPlanningIntent = z
  .object({ prompt: z.string().trim().min(1).max(COWORK_INTENT_MAX) })
  .strict()
  .meta({ id: 'CoworkPlanningIntent' });

/** The planning run's ceilings from the company execution policy. */
export const PlanDraftLimits = z
  .object({
    maxTotalTokens: z.number(),
    maxCostMicros: z.number(),
    maxDurationSeconds: z.number(),
  })
  .strict()
  .meta({ id: 'PlanDraftLimits' });

/**
 * ADR-0217: what the person reviewed before "Draft plan", as the preview returned it. The API
 * signs it for the caller, tenant, objective, project and employee (`token`); the create checks
 * the signature, then compares every field with what is true now and refuses a changed one (412).
 * `policyVersion` 0 is the company's default execution policy (never saved).
 */
export const PlanDraftPreviewBasis = z
  .object({
    objectiveVersion: Version,
    projectVersion: Version,
    agentVersion: Version,
    policyVersion: z.number().int().min(0),
    execution: z.enum(['platform', 'pool']),
    workerPoolId: Uuid.nullable(),
    /** The routes the planner may use, in order (allowed by the policy). */
    routes: z.array(z.string().min(1).max(300)).min(1).max(50),
    limits: PlanDraftLimits,
    token: z.string().min(1).max(4096),
  })
  .strict()
  .meta({ id: 'PlanDraftPreviewBasis' });

/** ADR-0217: the basis pinned on a draft: as reviewed, without its signature. */
export const PlanDraftPinnedBasis = PlanDraftPreviewBasis.omit({ token: true })
  .strict()
  .meta({ id: 'PlanDraftPinnedBasis' });

export const PlanDraftCreate = z
  .object({
    /** Must be a project linked to the objective. */
    projectId: Uuid,
    /** The AI employee who plans; it gets no tools at all. */
    agentId: Uuid,
    /**
     * ADR-0103: agreed requirements of the project to plan against. Their key and statement are
     * snapshotted with the draft and given to the planner as data; tasks may map only to them.
     */
    requirementIds: RequirementIds.optional(),
    /**
     * ADR-0217: a Cowork draft. The prompt is pinned on the draft and given to the planner. It
     * needs `basis`: without one the API answers 428, with a changed one 412.
     */
    intent: CoworkPlanningIntent.optional(),
    /** ADR-0217: the preview basis reviewed for this selection; only with `intent`. */
    basis: PlanDraftPreviewBasis.optional(),
  })
  .strict()
  .refine((v) => v.basis === undefined || v.intent !== undefined, {
    message: 'a preview basis is sent only with a Cowork intent',
    path: ['basis'],
  })
  .meta({ id: 'PlanDraftCreate' });

/**
 * ADR-0103: a requirement selected for a draft, as snapshotted at creation, with its current
 * lifecycle: apply refuses to link a requirement that is no longer agreed (map it away first).
 */
export const PlanDraftRequirement = z
  .object({
    id: Uuid,
    key: z.string(),
    statement: z.string(),
    version: Version,
    currentStatus: z.enum(['draft', 'agreed', 'superseded']),
    currentVersion: Version,
    /**
     * ADR-0111: the requirement that replaced it since, if any. Never applied in its place: the
     * plan still maps to the requirement it was drafted against.
     */
    replacedBy: z
      .object({
        id: Uuid,
        key: z.string(),
        status: z.string(),
        /** ADR-0114: the successor's statement and version now, shown beside the snapshot's. */
        statement: z.string(),
        version: Version,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'PlanDraftRequirement' });

/**
 * ADR-0114: a person's repair of a ready draft: the chosen proposed tasks realize the agreed
 * successor of a superseded requirement of the snapshot instead. The snapshot itself never
 * changes; the successor is recorded as it was agreed at that moment.
 */
export const PlanDraftAmendment = z
  .object({
    id: Uuid,
    predecessorId: Uuid,
    predecessorKey: z.string(),
    successorId: Uuid,
    successorKey: z.string(),
    successorVersion: Version,
    successorStatement: z.string(),
    /** The successor's lifecycle now; apply refuses one that is no longer agreed. */
    successorCurrentStatus: z.enum(['draft', 'agreed', 'superseded']),
    taskKeys: z.array(PlanTaskKey),
    /** The draft version the person amended (the next version carries the change). */
    draftVersion: Version,
    createdBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'PlanDraftAmendment' });

/**
 * ADR-0114: "Use agreed successor" (If-Match on the draft): remap the chosen tasks from a
 * superseded requirement of the snapshot to the successor named, which must still be the agreed
 * requirement that replaced it in the draft's project.
 */
export const PlanDraftSuccessorRemap = z
  .object({
    predecessorId: Uuid,
    successorId: Uuid,
    taskKeys: z
      .array(PlanTaskKey)
      .min(1)
      .max(PLAN_MAX_TASKS)
      .refine((v) => new Set(v).size === v.length, { message: 'each task may appear once' }),
  })
  .strict()
  .meta({ id: 'PlanDraftSuccessorRemap' });

export const PlanDraftTask = z
  .object({
    key: PlanTaskKey,
    position: z.number().int().min(0),
    title: z.string(),
    description: z.string(),
    acceptanceCriteria: z.array(z.string()),
    dependsOn: z.array(z.string()),
    selected: z.boolean(),
    /** Set once the draft is applied and this task was created. */
    createdTaskId: Uuid.nullable(),
    /** ADR-0103: requirements of the draft this task is proposed to realize (trace links). */
    requirementIds: z.array(Uuid),
  })
  .strict()
  .meta({ id: 'PlanDraftTask' });

const PlanDraftBase = z.object({
  id: Uuid,
  companyId: Uuid,
  objectiveId: Uuid,
  /** Objective version the plan was drafted from; apply refuses a changed objective. */
  objectiveVersion: Version,
  projectId: Uuid,
  projectName: z.string(),
  agentId: Uuid,
  agentVersion: Version,
  plannerName: z.string(),
  /**
   * ADR-0143: the private worker pool the planner's call runs on, pinned when the draft was
   * created (null: the platform worker). Its name as it is now.
   */
  workerPool: z.object({ id: Uuid, name: z.string() }).strict().nullable().default(null),
  status: PlanDraftStatus,
  planningRunId: Uuid,
  modelRoutes: z.array(z.string()),
  /** Route that answered; null until the planning run called a model successfully. */
  modelRoute: z.string().nullable(),
  limits: z
    .object({
      maxTotalTokens: z.number(),
      maxCostMicros: z.number(),
      maxDurationSeconds: z.number(),
    })
    .strict(),
  usage: z
    .object({ promptTokens: z.number(), completionTokens: z.number(), costMicros: z.number() })
    .strict(),
  /**
   * Whether the planning run's usage is known (ADR-0062): false while generating, for a run that
   * ended without a usage report (a timeout, a crashed activity) and for drafts from before
   * migration 0048. Unknown usage is never counted as zero spend.
   */
  usageMeasured: z.boolean(),
  failureReason: z.string().nullable(),
  /** Set at hand-off; a draft still generating after it is failed by the reconciler (ADR-0062). */
  dispatchDeadline: Timestamp.nullable(),
  /**
   * The durable hand-off to the planning workflow (ADR-0086); null for drafts from before it.
   * `pending`: not yet confirmed (shown as "confirming dispatch"): the same workflow is looked
   * up and, only when it is confirmed missing, started again within a bounded window.
   */
  dispatch: z
    .object({
      /** `cancelled`: withdrawn with its draft before the hand-off was confirmed (ADR-0091). */
      state: z.enum(['pending', 'started', 'refused', 'cancelled']),
      attempts: z.number().int().min(0),
    })
    .strict()
    .nullable(),
  /** Set when the draft was cancelled (ADR-0091). */
  cancellation: PlanDraftCancellation.nullable(),
  createdBy: Uuid,
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
  generatedAt: Timestamp.nullable(),
  appliedAt: Timestamp.nullable(),
  appliedBy: Uuid.nullable(),
  /** ADR-0103: the failed draft this one generates again. */
  retryOf: Uuid.nullable(),
  /** ADR-0103: the draft that generates this failed one again, once someone did. */
  replacedBy: Uuid.nullable(),
  /**
   * ADR-0217: the Cowork prompt the planner was given, pinned at creation (a retry keeps it);
   * null for a draft from the objective page or from before migration 0198.
   */
  coworkIntent: z.object({ prompt: z.string() }).strict().nullable().default(null),
  /** ADR-0217: the preview basis reviewed before drafting (null with `coworkIntent`). */
  previewBasis: PlanDraftPinnedBasis.nullable().default(null),
});
/**
 * ADR-0148: a person's confirmation that a ready plan, as it stood at `draftVersion`, serves the
 * objective at `toObjectiveVersion` (it served `fromObjectiveVersion` before). The objective text
 * that was confirmed is recorded with it. It creates no task and calls no model.
 */
export const PlanDraftObjectiveConfirmation = z
  .object({
    id: Uuid,
    draftVersion: Version,
    fromObjectiveVersion: Version,
    toObjectiveVersion: Version,
    objectiveTitle: z.string(),
    objectiveDescription: z.string(),
    confirmedBy: Uuid,
    confirmedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'PlanDraftObjectiveConfirmation' });

/**
 * ADR-0148: "Review objective changes" (If-Match on the draft): confirm that the plan, with its
 * human edits, serves the objective revision the person compared. Both versions are the ones
 * they saw; a plan or objective that moved since is 412, and nothing is created.
 */
export const PlanDraftObjectiveConfirm = z
  .object({ fromObjectiveVersion: Version, toObjectiveVersion: Version })
  .strict()
  .refine((v) => v.toObjectiveVersion > v.fromObjectiveVersion, {
    message: 'toObjectiveVersion must be newer than fromObjectiveVersion',
    path: ['toObjectiveVersion'],
  })
  .meta({ id: 'PlanDraftObjectiveConfirm' });

export const PlanDraft = PlanDraftBase.extend({
  /**
   * ADR-0148: the objective text the planner was given (immutable); `objectiveVersion` is its
   * version. Shown beside the current objective when it changed.
   */
  plannedObjective: z.object({ title: z.string(), description: z.string() }).strict(),
  /**
   * ADR-0148: the objective revision the plan serves: the latest confirmed one, else the one it
   * was drafted from. Apply refuses the plan while the objective is at another version.
   */
  servesObjectiveVersion: Version,
  /** ADR-0148: objective changes people confirmed on this plan, oldest first. */
  objectiveConfirmations: z.array(PlanDraftObjectiveConfirmation),
  tasks: z.array(PlanDraftTask),
  /** ADR-0103: the requirements selected at creation, in the order chosen. */
  requirements: z.array(PlanDraftRequirement),
  /** ADR-0114: remaps to agreed successors people made while reviewing, oldest first. */
  amendments: z.array(PlanDraftAmendment),
})
  .strict()
  .meta({ id: 'PlanDraft' });
export const PlanDraftSummary = PlanDraftBase.extend({ taskCount: z.number().int().min(0) })
  .strict()
  .meta({ id: 'PlanDraftSummary' });
export const PlanDraftList = z
  .object({ items: z.array(PlanDraftSummary) })
  .strict()
  .meta({ id: 'PlanDraftList' });

/**
 * ADR-0148: whether the selected planner can draft a plan for the selected project of this
 * objective now, read from the current objective, project, employee, execution policy, model
 * endpoints and pool heartbeats. Read-only: no draft, hold, job or provider request. The create
 * applies the same checks again.
 */
export const PlanDraftPreviewQuery = z
  .object({ projectId: Uuid, agentId: Uuid })
  .strict()
  .meta({ id: 'PlanDraftPreviewQuery' });
export const PlanDraftPreviewRoute = z
  .object({
    route: z.string(),
    /**
     * usable: the planning call can use it; skipped: the worker passes it over (a secret-store
     * credential on a pool); unavailable: the call would fail on it (no endpoint for the route).
     */
    state: z.enum(['usable', 'skipped', 'unavailable']),
    /** What the platform knows about it, e.g. an env: credential only the pool host resolves. */
    note: z.string().nullable(),
  })
  .strict();
export const PlanDraftPreview = z
  .object({
    objectiveId: Uuid,
    objectiveVersion: Version,
    projectId: Uuid,
    agentId: Uuid,
    /** The employee version the verdict describes; null when it was not reached. */
    agentVersion: Version.nullable(),
    /** Where the planning call runs; null when it was not reached. */
    execution: z.enum(['platform', 'pool']).nullable(),
    workerPool: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    /** The routes the plan would be drafted with, in order (allowed by the policy). */
    routes: z.array(PlanDraftPreviewRoute),
    eligible: z.boolean(),
    /** The first reason a create would be refused now, with what to do; null when eligible. */
    blocking: z
      .object({ code: z.string(), message: z.string(), remedy: z.string().nullable() })
      .strict()
      .nullable(),
    /** ADR-0217: the project version the verdict describes; null when it was not reached. */
    projectVersion: Version.nullable().default(null),
    /**
     * ADR-0217: the execution policy revision (0: the default policy); null when not reached.
     */
    policyVersion: z.number().int().min(0).nullable().default(null),
    /** ADR-0217: the planning run's ceilings; null when not reached. */
    limits: PlanDraftLimits.nullable().default(null),
    /**
     * ADR-0217: the project's hard monthly spend limit and what is left of it now; null when the
     * project has none (or it was not reached). The planning run is charged against it.
     */
    projectSpend: z
      .object({
        month: z.string(),
        limitMicros: z.number().int(),
        remainingMicros: z.number().int(),
      })
      .strict()
      .nullable()
      .default(null),
    /** ADR-0217: what a Cowork draft sends back as reviewed; null unless eligible. */
    basis: PlanDraftPreviewBasis.nullable().default(null),
  })
  .strict()
  .meta({ id: 'PlanDraftPreview' });

/** Cancels a draft or generating plan (If-Match); the creator or an owner/admin (ADR-0091). */
export const PlanDraftCancel = z.object({}).strict().meta({ id: 'PlanDraftCancel' });

/**
 * ADR-0095: the caller removes a ready plan from their own work queue for the version in If-Match.
 * Nothing else changes: the draft stays ready and other recipients still see it.
 */
export const PlanDraftQueueDismiss = z
  .object({
    /**
     * ADR-0139: the review assignment revision the caller saw (0: never handed off). When given,
     * a dismissal made after the plan was handed off again is refused (412), so it cannot hide
     * an item that came back to the caller. Omitted: the current revision.
     */
    assignmentRevision: z.number().int().min(0).optional(),
  })
  .strict()
  .meta({ id: 'PlanDraftQueueDismiss' });

/**
 * ADR-0103: "Generate again" for a failed draft (If-Match): a new draft and planning run for the
 * same objective, project, planner and requirements, under the current eligibility and budget
 * checks, naming the failed draft. A failed draft is replaced once; asking again answers with
 * the same replacement.
 */
export const PlanDraftRetry = z.object({}).strict().meta({ id: 'PlanDraftRetry' });
export const PlanDraftQueueDismissal = z
  .object({
    draftId: Uuid,
    draftVersion: z.number().int().positive(),
    /** ADR-0139: the review assignment revision the dismissal belongs to (0: before any handoff). */
    assignmentRevision: z.number().int().min(0),
    dismissedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'PlanDraftQueueDismissal' });

/** Edits proposed tasks by key while the draft is ready (If-Match). Keys never change. */
export const PlanDraftTaskEdit = z
  .object({
    key: PlanTaskKey,
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().max(10000).optional(),
    acceptanceCriteria: Criteria.optional(),
    dependsOn: DependsOn.optional(),
    selected: z.boolean().optional(),
    /** ADR-0103: correct the task's requirement mapping (requirements of this draft only). */
    requirementIds: RequirementIds.optional(),
  })
  .strict()
  .refine((v) => Object.entries(v).some(([k, x]) => k !== 'key' && x !== undefined), {
    message: 'at least one field besides key is required',
  });
export const PlanDraftUpdate = z
  .object({ tasks: z.array(PlanDraftTaskEdit).min(1).max(PLAN_MAX_TASKS) })
  .strict()
  .refine((v) => new Set(v.tasks.map((t) => t.key)).size === v.tasks.length, {
    message: 'each key may appear once',
    path: ['tasks'],
  })
  .meta({ id: 'PlanDraftUpdate' });

// ------------------------------------------------------------------ launch (ADR-0062)
/** One created task of an applied draft to start now (independent) or authorize in advance. */
export const PlanLaunchItem = z
  .object({
    taskId: Uuid,
    /** The AI employee who runs it. */
    agentId: Uuid,
    /** Attached before the run when the work needs a repository; a repository of the project. */
    repositoryId: Uuid.optional(),
    /** Expiry of the run intent of a task that waits for others (default: the longest allowed). */
    expiresAt: Timestamp.optional(),
    /**
     * ADR-0128: one repair of a failing final test (ADR-0122) for the run this item starts, now or
     * when its dependencies clear (default false). A coding task only: a repository and an
     * employee with workspace tools, or this item alone is refused.
     */
    testRepair: z.boolean().optional(),
    /**
     * ADR-0174: publish only if the final tests pass (ADR-0169) for the run this item starts, now
     * or when its dependencies clear (default false). A coding task only, as testRepair; for a
     * deferred start, on a private pool, an online worker with the feature is needed now and
     * again when the last blocker clears. An ineligible item is refused alone.
     */
    publishOnlyIfGreen: z.boolean().optional(),
    /**
     * ADR-0185: "Repository change required" (ADR-0179) for the run this item starts, now or when
     * its dependencies clear (default false). A task with a repository and an employee that may
     * write workspace files, or this item alone is refused with nothing changed for it.
     */
    repositoryChangeRequired: z.boolean().optional(),
    /**
     * ADR-0133: start this item now from a passing baseline check (ADR-0128), by its id only. The
     * API reads the provider head before the launch transaction and re-checks the check under the
     * item's task lock, as a direct start does. An item that would wait for other work, or whose
     * check is stale, another tenant's, of another repository or execution environment, or would
     * continue a reviewed pull request, is refused alone with nothing changed for it.
     */
    baselineCheckId: Uuid.optional(),
    /** The task version the person reviewed; a changed task is refused (412). */
    expectedVersion: Version,
  })
  .strict();
export const PlanDraftLaunch = z
  .object({ items: z.array(PlanLaunchItem).min(1).max(PLAN_MAX_TASKS) })
  .strict()
  .refine((v) => new Set(v.items.map((i) => i.taskId)).size === v.items.length, {
    message: 'each task may appear once',
    path: ['items'],
  })
  .meta({ id: 'PlanDraftLaunch' });
export const PLAN_LAUNCH_OUTCOMES = [
  'started',
  'authorized',
  'already_launched',
  'refused',
] as const;
export const PlanLaunchOutcome = z
  .object({
    taskId: Uuid,
    /**
     * started: a run was queued; authorized: a one-shot run intent waits for the task's
     * dependencies; already_launched: an earlier launch of this draft covered it (nothing new);
     * refused: nothing was changed for this task, see reasons.
     */
    outcome: z.enum(PLAN_LAUNCH_OUTCOMES),
    runId: Uuid.nullable(),
    intentId: Uuid.nullable(),
    reasons: z.array(z.object({ code: z.string(), message: z.string() }).strict()),
    /**
     * ADR-0174: on a started or authorized item, the publish-only-if-green choice recorded on its
     * run or run intent; absent otherwise.
     */
    publishOnlyIfGreen: z.boolean().optional(),
    /**
     * ADR-0185: on a started or authorized item, the "repository change required" choice
     * recorded on its run or run intent; absent otherwise.
     */
    repositoryChangeRequired: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'PlanLaunchOutcome' });
export const PlanDraftLaunchResult = z
  .object({ draftId: Uuid, items: z.array(PlanLaunchOutcome) })
  .strict()
  .meta({ id: 'PlanDraftLaunchResult' });
/** A created task of an applied draft, as the launch step shows it. */
export const PlanLaunchTask = z
  .object({
    key: PlanTaskKey,
    taskId: Uuid,
    title: z.string(),
    state: z.string(),
    version: Version,
    repositoryId: Uuid.nullable(),
    /** Tasks it waits for that are not accepted yet; empty means it can start now. */
    waitsFor: z.array(z.object({ taskId: Uuid, title: z.string() }).strict()),
    launch: z
      .object({
        outcome: z.enum(['started', 'authorized']),
        agentId: Uuid,
        taskVersion: Version,
        runId: Uuid.nullable(),
        intentId: Uuid.nullable(),
        /** Current state of the recorded run intent (it may since have been used or voided). */
        intentState: z.enum(['active', 'consumed', 'cancelled', 'failed']).nullable(),
        /** ADR-0128: the one-repair choice recorded on the run or run intent it launched. */
        testRepair: z.boolean(),
        /** ADR-0174: the publish-only-if-green choice recorded on the run or run intent. */
        publishOnlyIfGreen: z.boolean(),
        /** ADR-0185: the "repository change required" choice recorded on the run or run intent. */
        repositoryChangeRequired: z.boolean(),
        /** ADR-0133: the tested commit the started run is pinned to, or null. */
        baselineSha: z.string().nullable(),
        createdBy: Uuid,
        createdAt: Timestamp,
      })
      .strict()
      .nullable(),
  })
  .strict();
export const PlanDraftLaunchView = z
  .object({ draftId: Uuid, tasks: z.array(PlanLaunchTask) })
  .strict()
  .meta({ id: 'PlanDraftLaunchView' });

/**
 * ADR-0139: preview one launch row for the employee and repository actually selected, without
 * attaching the repository. Every response names the task version, employee and repository it
 * describes, so a client can drop a response that no longer matches the row.
 */
export const PlanLaunchPreviewQuery = z
  .object({
    taskId: Uuid,
    agentId: Uuid,
    /** The repository the row would attach; omitted: the one attached now (or none). */
    repositoryId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'PlanLaunchPreviewQuery' });
export const PlanLaunchPreview = z
  .object({
    draftId: Uuid,
    taskId: Uuid,
    taskVersion: Version,
    agentId: Uuid,
    /** The repository the preview describes: the proposed one, else the attached one. */
    repositoryId: Uuid.nullable(),
    repositoryName: z.string().nullable(),
    /** Where a run of this employee executes. */
    execution: z.enum(['platform', 'pool']),
    workerPoolId: Uuid.nullable(),
    workerPoolName: z.string().nullable(),
    /** Whether the task waits for other work (its start would be deferred). */
    waits: z.boolean(),
    /** The first reason a launch of this row would be refused, or null. */
    blocking: z.object({ code: z.string(), message: z.string() }).strict().nullable(),
    /**
     * A current passing baseline check this row may start from now (ADR-0133): of this
     * repository, on this employee's execution environment, at the provider head. Null for a
     * row that would wait, has no repository, or has no such check; `testedNote` says why.
     */
    tested: z
      .object({
        checkId: Uuid,
        repositoryName: z.string(),
        defaultBranch: z.string(),
        commitSha: z.string(),
        runner: z.string(),
        profileVersion: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    testedNote: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'PlanLaunchPreview' });

// ------------------------------------------------------------------ plan review handoff (ADR-0139)
/**
 * Hand a ready plan's review to a teammate (If-Match: the draft version). `expectedRevision` is
 * the assignment revision the caller saw (0: never handed off); a later handoff is 412.
 */
/** ADR-0148: the longest "What needs review?" note a handoff carries. */
export const PLAN_REVIEW_NOTE_MAX = 1000;
export const PlanReviewHandoff = z
  .object({
    assigneeId: Uuid,
    expectedRevision: z.number().int().min(0),
    /**
     * ADR-0148: "What needs review?": plain text for the teammate (which dependency, criterion
     * or task needs a decision). Stored on this handoff only; never sent in a notification.
     */
    note: z.string().trim().min(1).max(PLAN_REVIEW_NOTE_MAX).optional(),
  })
  .strict()
  .meta({ id: 'PlanReviewHandoff' });
const PlanReviewPerson = z.object({ userId: Uuid, displayName: z.string() }).strict();

/** ADR-0153: the longest answer to a handoff's question. */
export const PLAN_REVIEW_ANSWER_MAX = 2000;
/**
 * ADR-0153 "Answer and return" (If-Match: the draft version reviewed). Answers the question of
 * the current assignment `assignmentId` (revision `expectedRevision`), held by the caller, and
 * returns the plan in the same transaction to the reviewer it came from. `assigneeId` is needed
 * only when that reviewer can no longer apply plans: then any eligible teammate (the handoff
 * candidates) receives it. The answer is plain text, never sent in a notification.
 */
export const PlanReviewAnswer = z
  .object({
    assignmentId: Uuid,
    expectedRevision: z.number().int().min(1),
    answer: z.string().trim().min(1).max(PLAN_REVIEW_ANSWER_MAX),
    assigneeId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'PlanReviewAnswer' });
/**
 * ADR-0153: one handoff question and, once given, its answer: who asked whom, at which draft
 * version, and who answered at which version and received the plan back. Immutable rows, so it
 * stays readable after later handoffs and edits.
 */
export const PlanReviewExchange = z
  .object({
    assignmentId: Uuid,
    revision: z.number().int().positive(),
    question: z.string(),
    askedBy: PlanReviewPerson,
    askedOf: PlanReviewPerson,
    askedAt: Timestamp,
    askedAtVersion: Version,
    answer: z
      .object({
        text: z.string(),
        answeredBy: PlanReviewPerson,
        answeredAt: Timestamp,
        /** The draft version the teammate reviewed when answering. */
        reviewedVersion: Version,
        returnedTo: PlanReviewPerson,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'PlanReviewExchange' });
/**
 * Who a ready plan's queue item waits for now, and how it got there. `recipient` null: it is
 * with owners and admins (`fallback` says why). Authorship and apply permission are unchanged by
 * a handoff: anyone who may apply plans still may.
 */
export const PlanReview = z
  .object({
    draftId: Uuid,
    draftVersion: Version,
    status: z.string(),
    /** The current assignment revision (0: never handed off). */
    revision: z.number().int().min(0),
    recipient: PlanReviewPerson.nullable(),
    /** creator: its creator; assignee: a teammate it was handed to; fallback: owners and admins. */
    routing: z.enum(['creator', 'assignee', 'fallback']),
    fallback: z.enum(['creator_ineligible', 'assignee_ineligible']).nullable(),
    assignment: z
      .object({
        id: Uuid,
        revision: z.number().int().positive(),
        draftVersion: Version,
        assignee: PlanReviewPerson,
        previous: PlanReviewPerson.nullable(),
        assignedBy: PlanReviewPerson,
        createdAt: Timestamp,
        /** ADR-0148: the handoff's "What needs review?" note (plain text), or null. */
        note: z.string().nullable(),
      })
      .strict()
      .nullable(),
    /** Whether the caller may hand it off now (its current recipient, or an owner/admin). */
    mayHandOff: z.boolean(),
    /** Who it may be handed to: active members who may apply plans, the recipient excluded. */
    candidates: z.array(PlanReviewPerson),
    /**
     * ADR-0153: set while the caller may "Answer and return": they hold the current assignment,
     * it carries an unanswered question, and the plan is ready. `returnTo` is the reviewer it came
     * from; when they can no longer apply plans (or there is none) `returnToEligible` is false and
     * a recipient is chosen from `candidates` (the caller excluded).
     */
    answerReturn: z
      .object({ returnTo: PlanReviewPerson.nullable(), returnToEligible: z.boolean() })
      .strict()
      .nullable(),
    /** ADR-0153: every handoff question on this plan with its answer, newest first. */
    exchanges: z.array(PlanReviewExchange),
  })
  .strict()
  .meta({ id: 'PlanReview' });

// ------------------------------------------------------------------ model output
/** What the planner must answer: JSON only, validated strictly (unknown fields are refused). */
export const PlanModelOutput = z
  .object({
    tasks: z
      .array(
        z
          .object({
            key: PlanTaskKey,
            title: z.string().trim().min(1).max(300),
            description: z.string().trim().max(10000).default(''),
            acceptanceCriteria: Criteria.default([]),
            dependsOn: DependsOn.default([]),
            /** ADR-0103: keys of the requirements given with the objective that it realizes. */
            requirements: z.array(RequirementKey).max(PLAN_MAX_REQUIREMENTS).default([]),
          })
          .strict(),
      )
      .min(1)
      .max(PLAN_MAX_TASKS),
  })
  .strict();
export type PlanModelOutput = z.infer<typeof PlanModelOutput>;

/**
 * The first dependency cycle among `tasks` (keys in order, first key repeated at the end), or
 * null. Dependencies on keys not in `tasks` are ignored (a deselected task is not applied).
 */
export function planCycle(tasks: readonly { key: string; dependsOn: readonly string[] }[]) {
  const deps = new Map(tasks.map((t) => [t.key, t.dependsOn.filter((d) => d !== t.key)]));
  const self = tasks.find((t) => t.dependsOn.includes(t.key));
  if (self) return [self.key, self.key];
  const state = new Map<string, 'open' | 'done'>();
  const path: string[] = [];
  const visit = (k: string): string[] | null => {
    if (state.get(k) === 'done') return null;
    if (state.get(k) === 'open') return [...path.slice(path.indexOf(k)), k];
    state.set(k, 'open');
    path.push(k);
    for (const d of deps.get(k) ?? []) {
      if (!deps.has(d)) continue;
      const c = visit(d);
      if (c) return c;
    }
    path.pop();
    state.set(k, 'done');
    return null;
  };
  for (const t of tasks) {
    const c = visit(t.key);
    if (c) return c;
  }
  return null;
}

export type PlanParseResult = { ok: true; plan: PlanModelOutput } | { ok: false; reason: string };

/**
 * Parses a planner answer. Accepts a bare JSON object, optionally inside one ```json fence.
 * Refuses anything else, duplicate keys, unknown or self dependencies, requirement keys that were
 * not given (ADR-0103) and cycles. The reason
 * names what was wrong, never the model's text.
 */
export function parsePlanOutput(
  text: string,
  /** ADR-0103: the requirement keys given to the planner; any other key is refused. */
  requirementKeys: readonly string[] = [],
): PlanParseResult {
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/.exec(text.trim());
  const body = (fenced?.[1] ?? text).trim();
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return { ok: false, reason: 'The planner did not answer with a JSON object.' };
  }
  const r = PlanModelOutput.safeParse(raw);
  if (!r.success) {
    const issues = r.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return {
      ok: false,
      reason: `The planner's answer does not match the plan format (${issues}).`.slice(0, 1000),
    };
  }
  const keys = r.data.tasks.map((t) => t.key);
  const dup = keys.find((k, i) => keys.indexOf(k) !== i);
  if (dup) return { ok: false, reason: `The planner used the task key ${dup} twice.` };
  for (const t of r.data.tasks)
    for (const d of t.dependsOn)
      if (!keys.includes(d))
        return { ok: false, reason: `Task ${t.key} depends on ${d}, which is not in the plan.` };
  for (const t of r.data.tasks)
    for (const k of t.requirements)
      if (!requirementKeys.includes(k))
        return {
          ok: false,
          reason: `Task ${t.key} names requirement ${k}, which was not given for this plan.`,
        };
  for (const t of r.data.tasks) t.requirements = [...new Set(t.requirements)];
  const cyc = planCycle(r.data.tasks);
  if (cyc)
    return { ok: false, reason: `The planned dependencies form a cycle (${cyc.join(' → ')}).` };
  return { ok: true, plan: r.data };
}
