import { z } from 'zod';
import {
  parseIntegrationToolId,
  DEFAULT_MAX_COST_MICROS,
  ROUTING_MODES,
  RUN_OUTCOMES,
  RUN_STATES,
  SANDBOX_NETWORK,
  TASK_STATES,
} from '@aicos/domain';
import { DisplayName, pageOf, Slug, Timestamp, Uuid, Version } from './common.js';
import { AgentDesignRole } from './design-system.js';
import { TaskCoordinatorPerson } from './task-coordinator.js';
import { ReworkContinuationRequest } from './test-profiles.js';
import { PoolWorkerVersionStatus } from './pools.js';
import { RunStartFromFiles } from './file-start.js';

export const BuiltinToolName = z.enum([
  'catalog_search',
  'task_details',
  'workspace_list',
  'workspace_read',
  'workspace_write',
  'run_tests',
  'submit_design_concept',
  'knowledge_search',
  'request_pull_request_merge',
  'web_search',
]);
/** An integration tool: `http:<alias>` or `mcp:<alias>:<tool>` (ADR-0036). */
export const IntegrationToolId = z
  .string()
  .max(100)
  .refine((v) => parseIntegrationToolId(v) !== null, {
    message: 'must be a built-in tool, http:<alias> or mcp:<alias>:<tool>',
  });
export const ToolName = z.union([BuiltinToolName, IntegrationToolId]);
export const ModelRoute = z
  .string()
  .regex(
    /^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$/,
    'must look like provider:model, e.g. ollama:qwen3:4b',
  );
/** Ordered model routes, preferred first (RUN-008). */
export const ModelRoutes = z
  .array(ModelRoute)
  .min(1)
  .max(5)
  .refine((r) => new Set(r).size === r.length, { message: 'routes must be distinct' });
const oneRouteField = (v: {
  modelRoute?: string | undefined;
  modelRoutes?: string[] | undefined;
}) => !(v.modelRoute !== undefined && v.modelRoutes !== undefined);

export const AgentCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    roleTitle: DisplayName,
    instructions: z.string().trim().min(1).max(20000),
    allowedTools: z.array(ToolName).max(30).default([]),
    /** Single preferred route (kept for compatibility); same as `modelRoutes: [route]`. */
    modelRoute: ModelRoute.optional(),
    /** Ordered routes, preferred first; later ones are fallbacks (RUN-008). */
    modelRoutes: ModelRoutes.optional(),
    /** Private worker pool of the company that serves this agent's model and workspace work. */
    workerPoolId: Uuid.nullable().default(null),
    /** Design role (DES-002): designers may submit concepts. */
    designRole: AgentDesignRole.default('none'),
  })
  .strict()
  .refine((v) => (v.modelRoute === undefined) !== (v.modelRoutes === undefined), {
    message: 'give exactly one of modelRoute or modelRoutes',
    path: ['modelRoutes'],
  })
  .meta({ id: 'AgentCreate' });
export const AgentStatus = z.enum(['active', 'paused', 'retired']);
/** Persistent employee configuration (RUN-001). Each change bumps the version; runs keep theirs. */
export const AgentUpdate = z
  .object({
    name: DisplayName.optional(),
    roleTitle: DisplayName.optional(),
    instructions: z.string().trim().min(1).max(20000).optional(),
    allowedTools: z.array(ToolName).max(30).optional(),
    modelRoute: ModelRoute.optional(),
    modelRoutes: ModelRoutes.optional(),
    /** `retired` is terminal. */
    status: AgentStatus.optional(),
    departmentId: Uuid.nullable().optional(),
    reportsToAgentId: Uuid.nullable().optional(),
    /** null moves the agent back to the platform worker. */
    workerPoolId: Uuid.nullable().optional(),
    designRole: AgentDesignRole.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .refine(oneRouteField, {
    message: 'give at most one of modelRoute or modelRoutes',
    path: ['modelRoutes'],
  })
  .meta({ id: 'AgentUpdate' });
export const Agent = z
  .object({
    id: Uuid,
    companyId: Uuid,
    departmentId: Uuid.nullable(),
    reportsToAgentId: Uuid.nullable(),
    slug: Slug,
    name: z.string(),
    roleTitle: z.string(),
    instructions: z.string(),
    instructionsDigest: z.string(),
    allowedTools: z.array(z.string()),
    /** The preferred route (first of modelRoutes). */
    modelRoute: z.string(),
    modelRoutes: z.array(z.string()),
    /** Private worker pool (RUN-012); null = the platform worker. */
    workerPoolId: Uuid.nullable(),
    designRole: AgentDesignRole,
    status: AgentStatus,
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Agent' });
export const AgentList = z
  .object({ items: z.array(Agent) })
  .strict()
  .meta({ id: 'AgentList' });

export const ExecutionPolicyUpdate = z
  .object({
    allowedTools: z.array(ToolName).max(30),
    allowedModelRoutes: z.array(ModelRoute).min(1).max(10),
    maxSteps: z.number().int().min(1).max(50),
    maxToolCalls: z.number().int().min(0).max(100),
    maxTotalTokens: z.number().int().min(1000).max(2_000_000),
    maxDurationSeconds: z.number().int().min(10).max(7200),
    /** Cost budget per run in integer micro-dollars (RUN-003). At 0 a run may still make one paid step (checked before each step), except on a project with a hard spend limit, where each call must fit the budget before it is sent (ADR-0069). */
    maxCostMicros: z.number().int().min(0).max(1_000_000_000_000).default(DEFAULT_MAX_COST_MICROS),
    /** `observed` ranks allowed routes by measured success, latency and cost (RUN-009). */
    routing: z.enum(ROUTING_MODES).default('ordered'),
    /** The sandbox has no network; no other value is accepted. */
    sandboxNetwork: z.literal(SANDBOX_NETWORK).default(SANDBOX_NETWORK),
  })
  .strict()
  .meta({ id: 'ExecutionPolicyUpdate' });
export const ExecutionPolicy = ExecutionPolicyUpdate.extend({
  companyId: Uuid,
  /** True when no policy was saved yet and the conservative defaults apply. */
  isDefault: z.boolean(),
  version: z.number().int().nonnegative(),
})
  .strict()
  .meta({ id: 'ExecutionPolicy' });

export const TaskState = z.enum(TASK_STATES);
export const TaskCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(10000).default(''),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
    /** Repository the task changes (enables workspace tools for coding runs). */
    repositoryId: Uuid.nullable().default(null),
    /** Design brief the task explores or implements (DES-008 link). */
    designBriefId: Uuid.nullable().default(null),
    /** Person who must accept the work (WORK-002): an active tenant member. */
    reviewerUserId: Uuid.nullable().default(null),
  })
  .strict()
  .meta({ id: 'TaskCreate' });
export const TaskUpdate = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().max(10000).optional(),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    reviewerUserId: Uuid.nullable().optional(),
    /**
     * Repository the task changes, owned by the task's project; null detaches it. Only before
     * the task's first run (a run's tools and authorization are fixed from it).
     */
    repositoryId: Uuid.nullable().optional(),
    /** Design brief of the task's project; null detaches it. Only before the first run. */
    designBriefId: Uuid.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .meta({ id: 'TaskUpdate' });
/** Where a work item came from (WORK-002). */
export const TaskSource = z.enum([
  'human',
  'capability_request',
  'change_proposal',
  'incident',
  'tracker',
  'blueprint',
  'plan_draft',
  // ADR-0246 (Cowork 18): a comparison attempt's child task.
  'comparison',
]);
export const Task = z
  .object({
    id: Uuid,
    projectId: Uuid,
    companyId: Uuid,
    title: z.string(),
    description: z.string(),
    acceptanceCriteria: z.array(z.string()),
    state: TaskState,
    assigneeAgentId: Uuid.nullable(),
    repositoryId: Uuid.nullable(),
    designBriefId: Uuid.nullable(),
    reviewerUserId: Uuid.nullable(),
    source: TaskSource,
    /** Originating record (capability request, change proposal, incident, tracker key...). */
    sourceRef: z.string().nullable(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
    /**
     * ADR-0192: who agreed to move the task forward (null: unclaimed). Present on the project's
     * Active view only; never part of the task's version.
     */
    coordinator: TaskCoordinatorPerson.nullable().optional(),
  })
  .strict()
  .meta({ id: 'Task' });
export const TaskPage = pageOf(Task).meta({ id: 'TaskPage' });
/**
 * A person's transition. On a review decision (in_review → ready to rework, or → accepted) the
 * reviewer may name the run being reviewed (a run of this task) and cite up to 20 evidence
 * records of the task, its runs or its pull requests (ADR-0056, ADR-0073). On acceptance,
 * `noEvidenceCited: true` records explicitly that no evidence informed the decision; it cannot
 * be combined with citations. All three are refused on any other transition.
 */
/**
 * The pull request a reviewer accepts, as it was on their screen (ADR-0080): its id, head and the
 * digest of the CI read shown (`PullRequest.checksObservationSha256`). The acceptance checks all
 * three against the pull request as it is now, in its own transaction; a moved head or a changed
 * CI read is 409 `review_observation_stale` naming what changed, and nothing is written.
 */
export const ReviewedPullRequest = z
  .object({
    pullRequestId: Uuid,
    headSha: z.string().regex(/^[0-9a-f]{40}$/),
    checksObservationSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .meta({ id: 'ReviewedPullRequest' });
/**
 * ADR-0105: the reviewer's assessment of one acceptance criterion, by its zero-based position and
 * its text in the version being accepted (both must match). `supported` names the evidence among
 * this acceptance's own `evidenceIds` that informed it (one record may support several
 * criteria); `unassessed` states that the reviewer did not assess it against evidence.
 */
export const CriterionAssessmentInput = z
  .object({
    position: z.number().int().min(0).max(99),
    criterion: z.string().min(1).max(2000),
    assessment: z.enum(['supported', 'unassessed']),
    evidenceIds: z.array(Uuid).max(20).default([]),
  })
  .strict()
  .meta({ id: 'CriterionAssessmentInput' });
/** ADR-0186: at most this many corrected versions are compared for one reviewed run. */
export const RUN_KNOWLEDGE_CORRECTION_KEYS_MAX = 2000;
/**
 * ADR-0186: one visible corrected version a run received, with the correction a decision on it
 * would bind to (the lineage head and whether it is invalidated, or the version's invalidation),
 * as an opaque key (`RunKnowledgeChanges.correctionKeys`).
 */
export const KnowledgeCorrectionKey = z.string().regex(/^[0-9a-f]{16}$/);
/**
 * ADR-0186: the corrected knowledge the reviewer saw for the run they accept, rechecked at
 * acceptance. `run`: the run named in `reviewedRunId` and `RunKnowledgeChanges.correctionKeys`
 * as the form showed them (every visible corrected version the run received, not only the listed
 * ones; none is an empty list). `no_run`: "No specific run", so no run's knowledge is compared.
 * The acceptance recomputes the set under lock; any version now corrected that is not among the
 * keys (newly corrected, a new lineage head, a head invalidated) is 409 `review_knowledge_changed`
 * and nothing is written. A version that left the reader's view (a restricted successor) is no
 * conflict.
 */
export const ReviewedKnowledge = z
  .discriminatedUnion('basis', [
    z
      .object({
        basis: z.literal('run'),
        runId: Uuid,
        correctionKeys: z.array(KnowledgeCorrectionKey).max(RUN_KNOWLEDGE_CORRECTION_KEYS_MAX),
      })
      .strict(),
    z.object({ basis: z.literal('no_run') }).strict(),
  ])
  .meta({ id: 'ReviewedKnowledge' });
export const TaskTransitionRequest = z
  .object({
    to: TaskState,
    reason: z.string().trim().min(1).max(2000),
    reviewedRunId: Uuid.optional(),
    evidenceIds: z.array(Uuid).max(20).optional(),
    noEvidenceCited: z.literal(true).optional(),
    /** Rework only (ADR-0074): continue the next run from an open pull request of this task. */
    continueFrom: ReworkContinuationRequest.optional(),
    /**
     * Acceptance only (ADR-0080): the pull request the reviewer reviewed, as they saw it. Omitted
     * together with `noPullRequestReviewed`, the receipt keeps the latest pull request as before
     * and records that no selection was stated.
     */
    reviewedPullRequest: ReviewedPullRequest.optional(),
    /** Acceptance only (ADR-0080): the reviewer reviewed no pull request; the receipt has none. */
    noPullRequestReviewed: z.literal(true).optional(),
    /**
     * Acceptance only (ADR-0105), optional: which cited evidence informed each criterion. When
     * given, every criterion of the accepted version is listed exactly once. Omitted, the receipt
     * records no criterion assessment.
     */
    criterionAssessments: z.array(CriterionAssessmentInput).max(100).optional(),
    /**
     * Acceptance only (ADR-0186), optional: the corrected knowledge shown for the reviewed run (or
     * "no specific run"). ADR-0190: omitted on an acceptance that names `reviewedRunId` (older
     * clients), no correction counts as acknowledged: any visible corrected version of that run
     * is 409 `review_knowledge_changed`; a clean run, or no run named, proceeds.
     */
    reviewedKnowledge: ReviewedKnowledge.optional(),
  })
  .strict()
  .meta({ id: 'TaskTransitionRequest' });
/** Evidence a review cites: a snapshot of the evidence record as the reviewer saw it. */
export const CitedEvidence = z
  .object({
    evidenceId: Uuid,
    evidenceType: z.string(),
    origin: z.string(),
    artifactUri: z.string().nullable(),
    summary: z.record(z.string(), z.unknown()),
    /** The record's content digest when it had one (null also on citations before ADR-0073). */
    contentSha256: z.string().nullable(),
    /** When the cited record was observed (null on citations before ADR-0073). */
    observedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'CitedEvidence' });
export const TaskTransition = z
  .object({
    id: Uuid,
    fromState: TaskState,
    toState: TaskState,
    actorType: z.enum(['human', 'agent', 'service']),
    actorId: Uuid,
    reason: z.string(),
    runId: Uuid.nullable(),
    /** Review decisions only: the run this rework rejected or this acceptance accepted. */
    reviewedRunId: Uuid.nullable(),
    /** Review decisions only: evidence the reviewer cited. */
    citedEvidence: z.array(CitedEvidence),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TaskTransition' });
/** Reviewer feedback from a rework transition (ADR-0056). Untrusted text: show it, never run it. */
export const ReviewFeedback = z
  .object({
    transitionId: Uuid,
    reason: z.string(),
    reviewedRunId: Uuid.nullable(),
    reviewerId: Uuid,
    createdAt: Timestamp,
    evidence: z.array(CitedEvidence),
  })
  .strict()
  .meta({ id: 'ReviewFeedback' });
/**
 * The feedback around one run: what it was given to fix (the rework it snapshotted when it was
 * queued) and the rework that rejected it, if any.
 */
export const RunReviewFeedback = z
  .object({ given: ReviewFeedback.nullable(), rejectedWith: ReviewFeedback.nullable() })
  .strict()
  .meta({ id: 'RunReviewFeedback' });

/** ADR-0107: an agreed requirement linked to the task, as a run's brief pinned it. */
export const RunBriefRequirement = z
  .object({
    id: Uuid,
    key: z.string(),
    version: z.number().int(),
    statement: z.string(),
  })
  .strict()
  .meta({ id: 'RunBriefRequirement' });
/**
 * ADR-0107: a task brief: title, description, ordered acceptance criteria, whether the title and
 * description came from a tracker issue (given to the model as untrusted data), and the agreed
 * requirements directly linked to the task, in key order.
 */
export const RunBriefContent = z
  .object({
    title: z.string(),
    description: z.string(),
    acceptanceCriteria: z.array(z.string()),
    trackerText: z.boolean(),
    requirements: z.array(RunBriefRequirement),
  })
  .strict()
  .meta({ id: 'RunBriefContent' });
export const RUN_BRIEF_CHANGES = [
  'title',
  'description',
  'acceptance_criteria',
  'tracker_text',
  'requirement_added',
  'requirement_removed',
  'requirement_superseded',
  'requirement_changed',
] as const;
/**
 * One difference between a run's pinned brief and the task now. Requirement changes name the
 * requirement (`requirement_removed`: no longer linked or no longer agreed, other than
 * superseded; `requirement_changed`: still agreed but its statement differs).
 */
export const RunBriefChange = z
  .object({
    kind: z.enum(RUN_BRIEF_CHANGES),
    requirementId: Uuid.nullable(),
    key: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'RunBriefChange' });
/**
 * ADR-0107: the brief a run works from, pinned when it was queued, compared with the task now.
 * `captured` is false for runs queued before briefs were pinned: they read the live task when
 * they started, without linked requirements, and `brief` is null and `changes` empty.
 */
export const RunBrief = z
  .object({
    runId: Uuid,
    taskId: Uuid,
    captured: z.boolean(),
    capturedAt: Timestamp.nullable(),
    brief: RunBriefContent.nullable(),
    current: RunBriefContent,
    changes: z.array(RunBriefChange),
  })
  .strict()
  .meta({ id: 'RunBrief' });

export const RunUsage = z
  .object({
    steps: z.number(),
    toolCalls: z.number(),
    promptTokens: z.number(),
    completionTokens: z.number(),
    /** Integer micro-dollars (OPS-002). */
    costMicros: z.number(),
  })
  .strict();
export const RunLimits = z
  .object({
    maxSteps: z.number(),
    maxToolCalls: z.number(),
    maxTotalTokens: z.number(),
    maxDurationSeconds: z.number(),
    /** Integer micro-dollars; null for runs queued before cost budgets existed. */
    maxCostMicros: z.number().nullable(),
  })
  .strict();
/** What the run may use, fixed when it was queued (RUN-010). */
export const RunAuthzCtx = z
  .object({
    /** Execution policy version (0 = defaults); null for runs queued before 0015. */
    policyVersion: z.number().int().nullable(),
    /** Effective tools the run may call. */
    tools: z.array(z.string()),
    connectionIds: z.array(Uuid),
    grantIds: z.array(Uuid),
  })
  .strict();
export const RUN_CANCEL_DELIVERY = [
  'pending',
  'delivered',
  'run_ended',
  'workflow_closed',
] as const;
export const AgentRun = z
  .object({
    /** ADR-0201: the mandate this run works under (implementer or reviewer). */
    mandateId: Uuid.nullable().optional(),
    /** ADR-0197: the finished run this run reviews, read-only. */
    reviewOfRunId: Uuid.nullable().optional(),
    id: Uuid,
    taskId: Uuid,
    taskTitle: z.string(),
    projectId: Uuid,
    agentId: Uuid,
    agentName: z.string(),
    agentVersion: z.number().int(),
    instructionsDigest: z.string(),
    /**
     * ADR-0102: the employee's name, role title and instructions were pinned when the run was
     * queued; false on runs queued before it (they run only while the employee is unchanged).
     */
    instructionsPinned: z.boolean(),
    /**
     * ADR-0122: chosen at start: a first failing pre-publication test report goes back to the run
     * for one repair attempt before it publishes. False on runs started before it.
     */
    testRepair: z.boolean(),
    /**
     * ADR-0169: chosen at start: the run publishes only when the clean-copy report of its final
     * workspace revision passes; otherwise it ends with that report and nothing is written to the
     * repository. False on runs started before it.
     */
    publishOnlyIfGreen: z.boolean(),
    /**
     * ADR-0179: chosen at start: the run must leave a net change in its repository (against the
     * recorded base tree) before it may go to review. An empty final answer gets one correction
     * within the remaining allowance; empty again, the run fails with the agent's explanation.
     * False on runs started before it.
     */
    repositoryChangeRequired: z.boolean(),
    /**
     * ADR-0128: the passing baseline check the run was started from and the commit it tested. The
     * run prepares exactly that commit, whatever the branch does later. Null: the default-branch
     * head at preparation (or a reviewed pull request's head for a continuing rework). A baseline
     * pass describes the unmodified code only; it is never evidence about the run's changes.
     */
    baselineCheckId: Uuid.nullable(),
    baselineSha: z
      .string()
      .regex(/^[0-9a-f]{40}$/)
      .nullable(),
    modelProvider: z.string(),
    modelId: z.string(),
    adapterId: z.string(),
    /** @aicos/agent-runtime version that served the run (RUN-011). */
    adapterVersion: z.string(),
    /** Ordered route candidates; fallbacks are run events (RUN-008). */
    modelRoutes: z.array(z.string()),
    routing: z.enum(ROUTING_MODES),
    authzCtx: RunAuthzCtx,
    /** Private worker pool the run was queued for (RUN-012); null = the platform worker. */
    workerPoolId: Uuid.nullable(),
    state: z.enum(RUN_STATES),
    outcome: z.enum(RUN_OUTCOMES).nullable(),
    effectiveTools: z.array(z.string()),
    limits: RunLimits,
    usage: RunUsage,
    /** Agent output. Unverified: it has no authority until a human accepts the task. */
    output: z.string().nullable(),
    failureReason: z.string().nullable(),
    initiatedBy: Uuid,
    /** X-Request-Id of the request that queued the run (NFR-011); null on earlier runs. */
    correlationId: Uuid.nullable(),
    cancelRequestedAt: Timestamp.nullable(),
    /** Who asked first (ADR-0092); a repeated request keeps the original actor and time. */
    cancelRequestedBy: Uuid.nullable(),
    /**
     * Delivery of the request to the run's workflow (ADR-0092): `pending` until the execution
     * service accepted it (retried), `delivered`, `run_ended` (the run stopped first) or
     * `workflow_closed`. Null when no cancellation was requested (or before 0079).
     */
    cancelDelivery: z.enum(RUN_CANCEL_DELIVERY).nullable(),
    /** started_at + limits.maxDurationSeconds; no effect is authorized at or after it. */
    deadlineAt: Timestamp.nullable(),
    /** The rework transition whose feedback this run was given (ADR-0056); null = none. */
    feedbackTransitionId: Uuid.nullable(),
    createdAt: Timestamp,
    startedAt: Timestamp.nullable(),
    endedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'AgentRun' });
/** One run in an AI employee's history (ADR-0216): the project, task and what it used. */
export const AgentRunHistoryItem = z
  .object({
    id: Uuid,
    projectId: Uuid,
    projectName: z.string(),
    taskId: Uuid,
    taskTitle: z.string(),
    state: z.enum(RUN_STATES),
    outcome: z.enum(RUN_OUTCOMES).nullable(),
    usage: RunUsage,
    failureReason: z.string().nullable(),
    createdAt: Timestamp,
    endedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'AgentRunHistoryItem' });
/**
 * ADR-0216: `GET /v1/agents/{agentId}/runs`, the agent's runs across every project of its
 * company, newest first (cursor paged), with totals over all of them (not only the page).
 * `succeeded` counts runs whose outcome is `completed_unverified` (finished; nothing is accepted
 * until a person reviews it); `failed` counts runs in state `failed`; `averageSeconds` is the
 * mean time from queueing to the end over `ended` runs, null when none ended.
 */
export const AgentRunHistory = z
  .object({
    agentId: Uuid,
    items: z.array(AgentRunHistoryItem),
    nextCursor: z.string().nullable(),
    totals: z
      .object({
        runs: z.number().int().min(0),
        succeeded: z.number().int().min(0),
        failed: z.number().int().min(0),
        cancelled: z.number().int().min(0),
        /** Queued or running now. */
        live: z.number().int().min(0),
        ended: z.number().int().min(0),
        averageSeconds: z.number().int().min(0).nullable(),
        promptTokens: z.number().int().min(0),
        completionTokens: z.number().int().min(0),
        costMicros: z.number().int().min(0),
        /** Projects the runs belong to. */
        projects: z.number().int().min(0),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'AgentRunHistory' });
export const RunStart = z
  .object({
    agentId: Uuid,
    /** ADR-0201: start the implementing run under this approved mandate (its terms are rechecked). */
    mandateId: Uuid.optional(),
    /**
     * ADR-0114: the repository the person saw the task with (null: none). When given, a start of
     * a task whose repository is now another is refused (412) instead of running on it unseen.
     */
    expectedRepositoryId: Uuid.nullable().optional(),
    /**
     * ADR-0122: when the pre-publication tests fail with a readable assertion failure, return
     * that report to the same run for one repair attempt (same workspace, route, pool, deadline
     * and remaining limits) before publishing. Only for runs that publish a pull request.
     */
    testRepair: z.boolean().optional(),
    /**
     * ADR-0169: publish only if the final tests pass. A failing, timed-out, empty or unreadable
     * report of the final workspace revision ends the run with that report and no branch or
     * pull request. Only for runs that publish a pull request; on a private pool it needs a
     * worker release that implements it.
     */
    publishOnlyIfGreen: z.boolean().optional(),
    /**
     * ADR-0179: "Repository change required" for an implementation task. A final answer whose
     * files hold no net change against the recorded base tree (nothing written, every write
     * reverted, a deletion of a file the base lacks) gets one correction within the run's
     * remaining limits and deadline; empty again, the run fails with the agent's explanation
     * instead of going to review. Only for runs that can change a repository; on a private pool
     * it needs a worker release that implements it.
     */
    repositoryChangeRequired: z.boolean().optional(),
    /**
     * ADR-0128: start from this passing baseline check. The API resolves its facts itself and
     * refuses (409) unless it is a completed passing check of the task's repository, on the
     * employee's execution environment, with the current test profile and runner image, at the
     * head the provider reports now. The run is pinned to the tested commit.
     */
    baselineCheckId: Uuid.optional(),
    /**
     * ADR-0161: start from the final files of this unpublished terminal attempt of the same task,
     * at its recorded base commit. Refused (409 file_start_unavailable) unless the attempt is
     * eligible; 412 when its terminal event or manifest is not the one given.
     */
    startFrom: RunStartFromFiles.optional(),
  })
  .strict()
  .meta({ id: 'RunStart' });
export const RunEvent = z
  .object({
    seq: z.number().int(),
    type: z.string(),
    payload: z.record(z.string(), z.unknown()),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunEvent' });
/** ADR-0149: the largest page of a run's events, and the inspector's page size. */
export const RUN_EVENT_PAGE_MAX = 500;
/**
 * ADR-0149: one page of a run's events in `(run, seq)` order, after the sequence `after`.
 * Sequences can have gaps; `next` continues after the last observed sequence, so an event
 * appended while a reader pages appears on a later page and none is repeated.
 */
export const RunEventList = z
  .object({
    items: z.array(RunEvent),
    /** How many of the run's events are at or before `after`: the first item is number position+1. */
    position: z.number().int().min(0),
    /** The `after` that continues this list (the last item's sequence, or the `after` given). */
    next: z.number().int().min(-1),
    /** More events were recorded after this page when it was read. */
    hasMore: z.boolean(),
    /** The `after` of the previous page of the same size; null on the first page. */
    previous: z.number().int().min(-1).nullable(),
  })
  .strict()
  .meta({ id: 'RunEventList' });
export const RunEventsQuery = z
  .object({
    after: z.coerce.number().int().min(-1).default(-1),
    limit: z.coerce.number().int().min(1).max(RUN_EVENT_PAGE_MAX).default(RUN_EVENT_PAGE_MAX),
  })
  .strict();

/**
 * ADR-0149: where a cited event is in the run's timeline: its number (1-based position) and the
 * `after` of the inspector page (pages of RUN_EVENT_PAGE_MAX from the first event) that holds it.
 */
export const RunEventPlace = z
  .object({
    seq: z.number().int().min(0),
    position: z.number().int().min(1),
    pageAfter: z.number().int().min(-1),
  })
  .strict()
  .meta({ id: 'RunEventPlace' });
export const RunCitedEvent = z
  .object({ event: RunEvent, place: RunEventPlace })
  .strict()
  .meta({ id: 'RunCitedEvent' });
/** Most pre-publication test reports the evidence read returns (a repaired run has two). */
export const RUN_EVIDENCE_REPORTS_MAX = 20;
/** Most refused calls a repeated-refusal citation resolves. */
export const RUN_EVIDENCE_CITATIONS_MAX = 50;
/**
 * ADR-0149: the outcome evidence of a run, resolved over the whole timeline rather than one page:
 * the pre-publication test reports, the first publication conflict, the terminal event and the
 * refused calls a repeated-refusal failure cites. Citations resolve within this run only; a cited
 * sequence the run never recorded is reported as not found rather than dropped.
 */
export const RunEvidence = z
  .object({
    pageSize: z.number().int().positive(),
    eventCount: z.number().int().min(0),
    lastSeq: z.number().int().min(0).nullable(),
    testReports: z.array(RunCitedEvent),
    conflict: RunCitedEvent.nullable(),
    terminal: RunCitedEvent.nullable(),
    refusal: z
      .object({
        tool: z.string().nullable(),
        code: z.string().nullable(),
        cited: z.array(
          z
            .object({
              seq: z.number().int(),
              /** Null when this run recorded no event with that sequence. */
              place: RunEventPlace.nullable(),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
    /** ADR-0169: the withheld publication (its report is the test report just before it). */
    withheld: RunCitedEvent.nullable(),
    /**
     * ADR-0169: the run ended for repeating the same successful workspace reads: the repeated
     * path and every read the cutoff cites (event references only, never file contents).
     */
    repeatedRead: z
      .object({
        path: z.string().nullable(),
        cited: z.array(
          z
            .object({
              seq: z.number().int(),
              /** Null when this run recorded no event with that sequence. */
              place: RunEventPlace.nullable(),
            })
            .strict(),
        ),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'RunEvidence' });

/** One edge of the dependency graph, seen from the task being read. */
export const TaskLink = z
  .object({ taskId: Uuid, title: z.string(), state: TaskState, reason: z.string() })
  .strict()
  .meta({ id: 'TaskLink' });
/**
 * Why a person may accept or send back a task in review (ADR-0061 §1): the named reviewer; any
 * member who may review and did not create it (no reviewer named); or its creator while nobody
 * else could.
 */
export const ReviewBasis = z
  .enum(['named_reviewer', 'reviewer', 'sole_reviewer'])
  .meta({ id: 'ReviewBasis' });
/**
 * Outcome (WORK-002), derived from the last transition and recorded evidence. `accepted` is
 * a human decision; evidenceCount says how much recorded evidence backs it.
 */
export const TaskOutcome = z
  .object({
    status: z.enum(['open', 'awaiting_review', 'accepted', 'failed', 'cancelled']),
    decidedBy: Uuid.nullable(),
    decidedByType: z.enum(['human', 'agent', 'service']).nullable(),
    decidedAt: Timestamp.nullable(),
    reason: z.string().nullable(),
    evidenceCount: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'TaskOutcome' });
/**
 * ADR-0105: the reviewer's assessment of one frozen criterion, as recorded with the acceptance:
 * its position and text in `acceptanceCriteria`, and the ids of the receipt's own cited evidence
 * that supports it (empty when `unassessed`). The reviewer's judgement, not a verified result.
 */
export const CriterionAssessment = z
  .object({
    position: z.number().int().nonnegative(),
    criterion: z.string(),
    assessment: z.enum(['supported', 'unassessed']),
    evidenceIds: z.array(Uuid),
  })
  .strict()
  .meta({ id: 'CriterionAssessment' });
/**
 * What exactly was accepted (ADR-0073). `recorded`: a person accepted through review and the
 * receipt froze the task version, criteria, reviewer, basis, reason, cited evidence (ids and
 * digests) and the pull request head. `workflow`: the capability-delivery workflow accepted the
 * provider task; no reviewer cited anything. `historical`: accepted before receipts existed;
 * only the transition is known, and nothing frozen should be inferred.
 */
export const AcceptanceReceipt = z
  .object({
    kind: z.enum(['recorded', 'workflow', 'historical']),
    transitionId: Uuid,
    acceptedAt: Timestamp,
    acceptedBy: Uuid,
    reason: z.string(),
    /** The task version the reviewer accepted; null when historical. */
    taskVersion: z.number().int().nullable(),
    taskTitle: z.string().nullable(),
    acceptanceCriteria: z.array(z.string()).nullable(),
    reviewBasis: ReviewBasis.nullable(),
    reviewedRunId: Uuid.nullable(),
    /**
     * `cited`: see `evidence`. `none_cited`: the reviewer stated that no evidence informed the
     * decision. `not_stated`: no statement was made (an API client or a workflow). Null when
     * historical.
     */
    evidenceBasis: z.enum(['cited', 'none_cited', 'not_stated']).nullable(),
    evidence: z.array(CitedEvidence),
    /**
     * How the pull request below was chosen (ADR-0080). `reviewed`: the reviewer named it and the
     * acceptance confirmed its head and CI read were the ones on their screen. `none_reviewed`:
     * the reviewer stated they reviewed no pull request. `not_stated`: no statement (an older
     * client or the workflow); the pull request is the latest one at acceptance. Null on receipts
     * before ADR-0080 and when historical.
     */
    pullRequestSelection: z.enum(['reviewed', 'none_reviewed', 'not_stated']).nullable(),
    /**
     * ADR-0105: per-criterion assessments in criterion order, or null when none were recorded
     * (the reviewer did not record any, the workflow accepted, or the receipt predates them).
     */
    criterionAssessments: z.array(CriterionAssessment).nullable(),
    /** The task's pull request as it was at acceptance, when it had one. */
    pullRequest: z
      .object({
        id: Uuid,
        number: z.number().int(),
        url: z.string(),
        headSha: z.string(),
        checksStatus: z.string().nullable(),
        /** The commit the checks were read for; differs from headSha when they were stale. */
        checksHeadSha: z.string().nullable(),
        /** Digest of the head and CI read as frozen (ADR-0080); null before it. */
        checksObservationSha256: z.string().nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'AcceptanceReceipt' });
/** Longest a run intent may wait for dependencies (ADR-0056). */
export const RUN_INTENT_MAX_DAYS = 7;
export const RUN_INTENT_FAILURES = [
  'expired',
  'task_changed',
  'author_not_allowed',
  'not_ready',
  /** ADR-0170: the pinned earlier attempt's files could not be resolved when unblocked. */
  'source_unavailable',
  /**
   * ADR-0174: the run publishes only if its final tests pass, and when unblocked it could no
   * longer withhold a failing publication (no repository or workspace tools, or no online worker
   * of the employee's private pool with that feature). Nothing started.
   */
  'publish_gate_unavailable',
  /** ADR-0194: the company paused new task runs before the dependencies cleared. Nothing started. */
  'company_paused',
] as const;
/**
 * A person's advance authorization for one employee to start one run on a task once its
 * dependencies clear (ADR-0056). The If-Match task version is part of the authorization.
 */
export const RunIntentPut = z
  .object({
    agentId: Uuid,
    expiresAt: Timestamp,
    /**
     * ADR-0128: the one-repair choice of ADR-0122 for the run this authorization starts
     * (default false). Needs a task with a repository and an employee with workspace tools.
     */
    testRepair: z.boolean().optional(),
    /**
     * ADR-0170: start the authorized run from this unpublished terminal attempt's files (ADR-0161),
     * as shown. Resolved now (409 file_start_unavailable, 412 when not the files shown) and again
     * under the task lock when the last blocker clears; a pin that no longer resolves fails the
     * intent (`source_unavailable`) and never falls back to a clean start or the latest attempt.
     */
    startFrom: RunStartFromFiles.optional(),
    /**
     * ADR-0174: the publish-only-if-green choice of ADR-0169 for the run this authorization
     * starts (default false), an immutable term of the intent. Needs a task with a repository, an
     * employee with workspace tools and, on a private pool, an online worker with the feature;
     * all three are checked again when the last blocker clears.
     */
    publishOnlyIfGreen: z.boolean().optional(),
    /**
     * ADR-0179: the "repository change required" choice for the run this authorization starts
     * (default false), an immutable term of the intent, pinned on the run when it starts.
     * ADR-0185: on a replacement that names the pending authorization (`replacesIntentId`), an
     * omitted value keeps that authorization's choice and only an explicit `false` turns it off;
     * every other put (a new authorization) defaults to false.
     */
    repositoryChangeRequired: z.boolean().optional(),
    /**
     * ADR-0174: the pending authorization this one replaces, exactly as the person saw it (null:
     * they saw none). When given, a task whose pending authorization is another one (a teammate
     * replaced or cancelled it, or it was used) is refused (412) and nothing changes. Omitted:
     * whatever authorization is pending is replaced (older clients).
     */
    replacesIntentId: Uuid.nullable().optional(),
  })
  .strict()
  .meta({ id: 'RunIntentPut' });
/**
 * ADR-0190: renew the pending authorization by changing only its expiry. `intentId` is the
 * pending authorization as the person saw it (If-Match: the task version). The employee, the
 * exact source and every execution term are copied from the stored authorization into its
 * immutable successor, and eligibility and source are checked again under the task lock. A
 * teammate's replacement, cancellation or use is 412 and nothing changes; a term or source that
 * no longer holds is refused with its reason and code (`errors[].path` names the kept term:
 * `agentId`, `testRepair`, `publishOnlyIfGreen`, `repositoryChangeRequired` or `startFrom`) and
 * needs a deliberate change (PUT run-intent).
 */
export const RunIntentRenew = z
  .object({
    intentId: Uuid,
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunIntentRenew' });
export const RunIntent = z
  .object({
    id: Uuid,
    taskId: Uuid,
    agentId: Uuid,
    agentName: z.string(),
    taskVersion: z.number().int(),
    expiresAt: Timestamp,
    /** `active` past its expiry is shown as `expired`; it can no longer be consumed. */
    status: z.enum(['active', 'expired', 'consumed', 'cancelled', 'failed']),
    createdBy: Uuid,
    createdAt: Timestamp,
    consumedAt: Timestamp.nullable(),
    runId: Uuid.nullable(),
    cancelledAt: Timestamp.nullable(),
    cancelledBy: Uuid.nullable(),
    failedAt: Timestamp.nullable(),
    failureCode: z.enum(RUN_INTENT_FAILURES).nullable(),
    failureReason: z.string().nullable(),
    /** ADR-0128: the run it starts may repair one failing final test; false on older intents. */
    testRepair: z.boolean(),
    /** ADR-0174: the run it starts publishes only if its final tests pass; false on older intents. */
    publishOnlyIfGreen: z.boolean(),
    /** ADR-0179: the run it starts must change its repository; false on older intents. */
    repositoryChangeRequired: z.boolean(),
    /** ADR-0170: the earlier attempt whose files the run starts from; null = a clean start. */
    startFrom: z
      .object({
        runId: Uuid,
        terminalSeq: z.number().int().nonnegative(),
        manifestDigest: z.string(),
        baseSha: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'RunIntent' });

export const TaskDetail = z
  .object({
    task: Task,
    /** The task's latest run intent, whatever its state; null = never authorized. */
    runIntent: RunIntent.nullable(),
    transitions: z.array(TaskTransition),
    runs: z.array(AgentRun),
    /** Tasks this one waits for. */
    dependsOn: z.array(TaskLink),
    /** Tasks waiting for this one. */
    blocks: z.array(TaskLink),
    /**
     * The `dependsOn` tasks that still hold this one back (ORG-003; ADR-0061 §2): neither
     * accepted nor cancelled, and not the provider task of a capability request whose delivery
     * released this task. The ready transition, run starts and run intents use the same rule.
     */
    blockingTaskIds: z.array(Uuid),
    /**
     * The caller's basis for accepting or sending back this task while it is in review
     * (ADR-0061 §1), or null when they may not. Evaluated now; the decision re-checks it.
     */
    reviewBasis: ReviewBasis.nullable(),
    outcome: TaskOutcome,
    /** What was accepted, once the task is accepted (ADR-0073); null otherwise. */
    acceptance: AcceptanceReceipt.nullable(),
  })
  .strict()
  .meta({ id: 'TaskDetail' });
/**
 * Transition result. After an acceptance, `unblockedDependents` lists the dependents whose
 * dependencies are now all accepted. They are not moved automatically; a person moves them, or
 * the run intent a person gave in advance starts their run (`runIntents`).
 */
export const TaskTransitionResult = Task.extend({
  unblockedDependents: z.array(
    z.object({ taskId: Uuid, title: z.string(), state: TaskState }).strict(),
  ),
  /** Dependents whose run intent this transition consumed or voided (ADR-0056). */
  runIntents: z.array(
    z
      .object({
        taskId: Uuid,
        intentId: Uuid,
        status: z.enum(['consumed', 'failed']),
        runId: Uuid.nullable(),
        failureReason: z.string().nullable(),
      })
      .strict(),
  ),
})
  .strict()
  .meta({ id: 'TaskTransitionResult' });

/** Run readiness (RUN-013): what a run would get, computed by the same checks a start uses. */
export const RunPreviewQuery = z
  .object({
    agentId: Uuid,
    /** ADR-0161: preview a start from this attempt's files (adds file_start_refused). */
    fromRunId: Uuid.optional(),
  })
  .strict();
export const RUN_READINESS_CODES = [
  /** The task is not in `ready`. */
  'task_not_ready',
  /** A dependency is neither accepted nor cancelled. */
  'dependency_open',
  'agent_paused',
  'agent_retired',
  /** No route of the agent is allowed by the execution policy. */
  'no_model_route',
  /** The agent names a private pool but pools are disabled on this deployment. */
  'pools_disabled',
  'pool_revoked',
  /** The agent's pool sent no heartbeat recently: a run would fail at dispatch. */
  'pool_offline',
  /** ADR-0123: the pool's last heartbeat came from a private worker release too old to run. */
  'pool_worker_outdated',
  /** Not blocking (ADR-0123): the pool's last heartbeat named a version the platform does not
   * recognize, so compatibility is not known before a job runs. */
  'pool_worker_version_unknown',
  /** Not blocking (ADR-0129): workers on a known-old release are online beside compatible ones;
   * model steps wait for a compatible worker, older ones take only other work. */
  'pool_worker_versions_mixed',
  /** Not blocking: a tool granted to the agent is not allowed by the execution policy. */
  'policy_denies_tool',
  /** Not blocking: a granted tool needs a repository or design brief the task does not have. */
  'tool_needs_context',
  /** The project's hard monthly spend limit has nothing left for a paid call (ADR-0069). */
  'spend_limit_exhausted',
  /** A private-pool employee with a paid route on a project with a hard limit (ADR-0069). */
  'pool_paid_route_capped',
  /** A private-pool employee with a paid route: the run's cost budget cannot bound it (ADR-0088). */
  'pool_paid_route_unbounded',
  /** Not blocking: a hard limit binds the project; each call reserves its bound first. */
  'spend_limit_active',
  /** Not blocking: no spend-ledger worker polls; the run can be queued and waits (ADR-0083). */
  'ledger_worker_offline',
  /** Not blocking: the execution service could not be asked whether a worker polls. */
  'ledger_worker_unknown',
  /** ADR-0161: the attempt's files cannot be started from (not eligible, or too large for the
   * employee's private pool). */
  'file_start_refused',
  /** ADR-0165: the run's tools need a working copy, and the task's repository is local git: a
   * coding run can prepare a working copy only from GitHub today. */
  'repository_local_only',
  /** ADR-0165: the run's tools need a working copy of a repository that is not verified. */
  'repository_unverified',
  /** ADR-0165: the repository has no connection, or one that is not an active GitHub one. */
  'repository_connection_inactive',
  /** ADR-0165: the repository's connection names no credential reference. */
  'repository_credential_missing',
] as const;
export const RunReadinessReason = z
  .object({
    code: z.enum(RUN_READINESS_CODES),
    /** True when a start would be refused (or fail at dispatch) for this reason. */
    blocking: z.boolean(),
    message: z.string(),
    /** ADR-0165: on a `repository_*` reason, the repository judged (where it is fixed). */
    repository: z
      .object({
        id: Uuid,
        name: z.string(),
        provider: z.string(),
        applicationId: Uuid,
        projectId: Uuid,
      })
      .strict()
      .optional(),
  })
  .strict()
  .meta({ id: 'RunReadinessReason' });
export const RunPreview = z
  .object({
    taskId: Uuid,
    agentId: Uuid,
    agentVersion: z.number().int(),
    /** No blocking reason: a start would be accepted now. Dispatch still re-checks. */
    ready: z.boolean(),
    routing: z.enum(ROUTING_MODES),
    /** Routes the policy allows, in the order the run would try them. */
    modelRoutes: z.array(z.string()),
    /** Granted ∩ policy ∩ implemented, for this task's context. */
    effectiveTools: z.array(z.string()),
    workerPool: z
      .object({
        id: Uuid,
        name: z.string(),
        status: z.enum(['active', 'revoked']),
        online: z.boolean(),
        lastSeenAt: Timestamp.nullable(),
        /** ADR-0123: what the last heartbeat reported, as an observation of the worker that sent it. */
        lastVersion: z.string().nullable(),
        versionStatus: PoolWorkerVersionStatus,
        /** The oldest private worker release the platform works with. */
        requiredVersion: z.string(),
      })
      .strict()
      .nullable(),
    limits: RunLimits,
    policyVersion: z.number().int().nonnegative(),
    reasons: z.array(RunReadinessReason),
  })
  .strict()
  .meta({ id: 'RunPreview' });
