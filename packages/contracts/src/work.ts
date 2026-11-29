import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES } from '@aicos/domain';
import { pageOf, Timestamp, Uuid, Version } from './common.js';
import { CriterionAssessment, RunUsage, TaskState } from './runtime.js';

/** Company objectives (PRD ORG-003): versioned goals that projects serve. */
export const ObjectiveStatus = z.enum(['proposed', 'active', 'achieved', 'abandoned']);
const IsoDate = z.iso.date().meta({ example: '2027-03-31' });

export const ObjectiveCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(5000).default(''),
    /** Accountable person: an active tenant member. Defaults to the creator. */
    ownerUserId: Uuid.optional(),
    targetDate: IsoDate.nullable().default(null),
  })
  .strict()
  .meta({ id: 'ObjectiveCreate' });
export const ObjectiveUpdate = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().max(5000).optional(),
    ownerUserId: Uuid.optional(),
    /** proposed → active → achieved | abandoned; proposed → abandoned. */
    status: ObjectiveStatus.optional(),
    targetDate: IsoDate.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .meta({ id: 'ObjectiveUpdate' });
export const Objective = z
  .object({
    id: Uuid,
    companyId: Uuid,
    title: z.string(),
    description: z.string(),
    ownerUserId: Uuid,
    status: ObjectiveStatus,
    targetDate: IsoDate.nullable(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Objective' });
export const ObjectiveList = z
  .object({ items: z.array(Objective) })
  .strict()
  .meta({ id: 'ObjectiveList' });
export const ObjectiveDetail = z
  .object({
    objective: Objective,
    projects: z.array(
      z
        .object({
          id: Uuid,
          slug: z.string(),
          name: z.string(),
          status: z.string(),
          /** Task counts keyed by state; states with no tasks are omitted. */
          taskCounts: z.partialRecord(TaskState, z.number().int().positive()),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ObjectiveDetail' });

/** Generic task dependency (ORG-003): `taskId` waits for `dependsOnTaskId` to be accepted. */
export const TaskDependencyCreate = z
  .object({ dependsOnTaskId: Uuid, reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'TaskDependencyCreate' });
export const TaskDependency = z
  .object({ taskId: Uuid, dependsOnTaskId: Uuid, reason: z.string(), createdAt: Timestamp })
  .strict()
  .meta({ id: 'TaskDependency' });

// ------------------------------------------------------------------ requirements (WORK-004)
/** draft → agreed → superseded; draft → superseded. An agreed statement is frozen. */
export const RequirementStatus = z.enum(['draft', 'agreed', 'superseded']);
export const RequirementCreate = z
  .object({
    statement: z.string().trim().min(1).max(2000),
    rationale: z.string().trim().max(5000).default(''),
  })
  .strict()
  .meta({ id: 'RequirementCreate' });
export const RequirementUpdate = z
  .object({
    statement: z.string().trim().min(1).max(2000).optional(),
    rationale: z.string().trim().max(5000).optional(),
    status: RequirementStatus.optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .meta({ id: 'RequirementUpdate' });
export const Requirement = z
  .object({
    id: Uuid,
    projectId: Uuid,
    companyId: Uuid,
    /** REQ-n, unique per project, assigned on create. */
    key: z.string().regex(/^REQ-[1-9][0-9]*$/),
    statement: z.string(),
    rationale: z.string(),
    status: RequirementStatus,
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Requirement' });
/**
 * `verified`: at least one linked task is accepted and has recorded evidence (on the task or one
 * of its runs). Anything less is `unverified`.
 */
export const TraceStatus = z.enum(['verified', 'unverified']);
/**
 * ADR-0099: what a linked accepted task's latest acceptance recorded about evidence, from the
 * acceptance receipt and its immutable citations. `cited`: the reviewer cited at least one
 * evidence record; `none_cited`: they stated none informed the decision; `not_stated`: they said
 * neither; `workflow`: the capability-delivery workflow accepted it; `historical`: accepted
 * without a receipt (before receipts were kept). A citation shows what the reviewer consulted,
 * not that every acceptance criterion passed.
 */
export const AcceptanceCitation = z
  .enum(['cited', 'none_cited', 'not_stated', 'workflow', 'historical'])
  .meta({ id: 'AcceptanceCitation' });
/**
 * ADR-0099: the linked tasks that are accepted, by what their acceptance recorded. Separate from
 * the ADR-0030 trace status, which any evidence on an accepted task satisfies.
 * `acceptedWithCitedEvidence` counts accepted tasks whose recorded human acceptance cited
 * evidence. The same derivation feeds the project list and the trace.
 */
export const AcceptanceCitationSummary = z
  .object({
    acceptedTasks: z.number().int().nonnegative(),
    acceptedWithCitedEvidence: z.number().int().nonnegative(),
    acceptedNoneCited: z.number().int().nonnegative(),
    acceptedNotStated: z.number().int().nonnegative(),
    acceptedByWorkflow: z.number().int().nonnegative(),
    acceptedHistorical: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'AcceptanceCitationSummary' });
export const RequirementList = z
  .object({
    items: z.array(
      Requirement.extend({
        linkCount: z.number().int().nonnegative(),
        trace: TraceStatus,
        acceptanceCitations: AcceptanceCitationSummary,
      }).strict(),
    ),
  })
  .strict()
  .meta({ id: 'RequirementList' });
export const RequirementSubjectType = z.enum([
  'task',
  'design_brief',
  'pull_request',
  'evidence',
  'interface_version',
]);
export const RequirementLinkCreate = z
  .object({ subjectType: RequirementSubjectType, subjectId: Uuid })
  .strict()
  .meta({ id: 'RequirementLinkCreate' });
export const RequirementLink = z
  .object({
    id: Uuid,
    requirementId: Uuid,
    subjectType: RequirementSubjectType,
    subjectId: Uuid,
    createdBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RequirementLink' });
const TraceEvidence = z
  .object({
    id: Uuid,
    subjectType: z.string(),
    subjectId: Uuid,
    evidenceType: z.string(),
    origin: z.string(),
    observedAt: Timestamp,
    /** Set when the evidence is linked directly; null when reached through a linked record. */
    linkId: Uuid.nullable(),
  })
  .strict();
export const RequirementTrace = z
  .object({
    requirement: Requirement,
    status: TraceStatus,
    acceptanceCitations: AcceptanceCitationSummary,
    tasks: z.array(
      z
        .object({
          linkId: Uuid,
          id: Uuid,
          projectId: Uuid,
          title: z.string(),
          state: TaskState,
          evidenceCount: z.number().int().nonnegative(),
          /**
           * The acceptance receipt of an accepted task (ADR-0073): who accepted which version,
           * what they cited and the pull request head they saw. Null while not accepted.
           */
          acceptance: z
            .object({
              kind: z.enum(['recorded', 'workflow', 'historical']),
              acceptedAt: Timestamp,
              acceptedBy: Uuid,
              taskVersion: z.number().int().nullable(),
              evidenceBasis: z.enum(['cited', 'none_cited', 'not_stated']).nullable(),
              citedEvidenceIds: z.array(Uuid),
              /** The acceptance transition; its receipt is on the task page. */
              transitionId: Uuid,
              /** ADR-0099: the same classification `acceptanceCitations` counts. */
              citation: AcceptanceCitation,
              /**
               * The cited records as the reviewer saw them (frozen with the acceptance): a later
               * CI refresh or new evidence never changes the digest or observation time.
               */
              citedEvidence: z.array(
                z
                  .object({
                    evidenceId: Uuid,
                    evidenceType: z.string(),
                    origin: z.string(),
                    contentSha256: z.string().nullable(),
                    observedAt: Timestamp.nullable(),
                  })
                  .strict(),
              ),
              /** ADR-0105: which cited evidence supports each criterion; null when not recorded. */
              criterionAssessments: z.array(CriterionAssessment).nullable(),
              pullRequestNumber: z.number().int().nullable(),
              pullRequestHeadSha: z.string().nullable(),
              /** How the pull request was chosen (ADR-0080); null before it or when historical. */
              pullRequestSelection: z.enum(['reviewed', 'none_reviewed', 'not_stated']).nullable(),
            })
            .strict()
            .nullable(),
        })
        .strict(),
    ),
    designBriefs: z.array(
      z.object({ linkId: Uuid, id: Uuid, title: z.string(), status: z.string() }).strict(),
    ),
    pullRequests: z.array(
      z
        .object({
          linkId: Uuid.nullable(),
          id: Uuid,
          taskId: Uuid,
          number: z.number().int(),
          url: z.string(),
          state: z.string(),
          checksStatus: z.string(),
          /** Coverage of the last check read (ADR-0071); null while never read. */
          checksCompleteness: z.enum(['complete', 'truncated', 'unavailable']).nullable(),
        })
        .strict(),
    ),
    interfaceVersions: z.array(
      z.object({ linkId: Uuid, id: Uuid, interfaceId: Uuid, semanticVersion: z.string() }).strict(),
    ),
    /** Evidence linked directly or recorded on linked tasks, their runs and pull requests. */
    evidence: z.array(TraceEvidence),
    /** The test results among `evidence` (contract, CI, consumer and provider tests). */
    tests: z.array(TraceEvidence),
  })
  .strict()
  .meta({ id: 'RequirementTrace' });

// ------------------------------------------------------------------ dashboard (WORK-001)
const TaskRef = z.object({ id: Uuid, title: z.string(), state: TaskState }).strict();
/** Who has to act next: a named person, or the team (project) that owns the work. */
export const ActionOwner = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('user'), userId: Uuid }).strict(),
    z.object({ type: z.literal('project'), projectId: Uuid, projectName: z.string() }).strict(),
  ])
  .meta({ id: 'ActionOwner' });
const next = { nextAction: z.string(), owner: ActionOwner };
export const BlockerReason = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('dependency'),
        task: TaskRef.extend({ projectId: Uuid }).strict(),
        ...next,
      })
      .strict(),
    z
      .object({
        kind: z.literal('capability_request'),
        request: z.object({ id: Uuid, title: z.string(), state: z.string() }).strict(),
        ...next,
      })
      .strict(),
    z
      .object({
        kind: z.literal('failed_run'),
        run: z
          .object({
            id: Uuid,
            outcome: z.enum(RUN_OUTCOMES).nullable(),
            failureReason: z.string().nullable(),
            endedAt: Timestamp.nullable(),
          })
          .strict()
          .nullable(),
        ...next,
      })
      .strict(),
    z
      .object({
        kind: z.literal('manual'),
        reason: z.string(),
        since: Timestamp,
        ...next,
      })
      .strict(),
  ])
  .meta({ id: 'BlockerReason' });
const CapabilitySummary = z
  .object({
    id: Uuid,
    title: z.string(),
    state: z.string(),
    priority: z.number().int(),
    /** The other side: the provider project for the consumer, the requester for the provider. */
    counterpartProjectId: Uuid,
    counterpartProjectName: z.string(),
    updatedAt: Timestamp,
  })
  .strict();
export const ProjectDashboard = z
  .object({
    project: z
      .object({ id: Uuid, name: z.string(), slug: z.string(), status: z.string() })
      .strict(),
    objective: z
      .object({
        id: Uuid,
        title: z.string(),
        status: z.string(),
        targetDate: z.string().nullable(),
      })
      .strict()
      .nullable(),
    counts: z
      .object({
        tasksByState: z.partialRecord(TaskState, z.number().int().positive()),
        /** Tasks in state `blocked`. */
        blocked: z.number().int().nonnegative(),
        openCapabilityRequests: z.number().int().nonnegative(),
        pendingReviews: z.number().int().nonnegative(),
        runs: z.number().int().nonnegative(),
      })
      .strict(),
    /** Usage of every run of the project, summed from the run records. */
    usage: RunUsage,
    /**
     * Open tasks held back, each with its actual state: `blocked` tasks, and tasks in other
     * states that wait on an open dependency or capability request, or whose run failed.
     */
    blockers: z.array(z.object({ task: TaskRef, reasons: z.array(BlockerReason).min(1) }).strict()),
    capabilityRequests: z
      .object({ asConsumer: z.array(CapabilitySummary), asProvider: z.array(CapabilitySummary) })
      .strict(),
    /** The last 20 runs, newest first. */
    recentRuns: z.array(
      z
        .object({
          id: Uuid,
          taskId: Uuid,
          taskTitle: z.string(),
          agentId: Uuid,
          agentName: z.string(),
          state: z.enum(RUN_STATES),
          outcome: z.enum(RUN_OUTCOMES).nullable(),
          usage: RunUsage,
          failureReason: z.string().nullable(),
          createdAt: Timestamp,
          endedAt: Timestamp.nullable(),
        })
        .strict(),
    ),
    pendingReviews: z.array(
      z
        .object({
          kind: z.enum(['task', 'design_brief']),
          id: Uuid,
          title: z.string(),
          /** The named reviewer; null means any member with the review permission. */
          reviewerUserId: Uuid.nullable(),
          /** Who created the work under review (task or brief). */
          createdBy: Uuid,
          /**
           * Whether the caller may review it now: for a task, the one review rule (ADR-0061: the
           * named reviewer; otherwise anyone who may review except the creator, who may only
           * while nobody else could); for a design brief, anyone but its creator (DES-004).
           */
          canReview: z.boolean(),
          since: Timestamp,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ProjectDashboard' });

// ------------------------------------------------------------------ timeline (WORK-001)
export const TimelineKind = z.enum([
  'task_transition',
  'run_state',
  'pull_request_opened',
  'pull_request_checks',
  'design_review',
  'capability_decision',
]);
export const TimelineItem = z
  .object({
    id: Uuid,
    at: Timestamp,
    kind: TimelineKind,
    actorType: z.enum(['human', 'agent', 'service']),
    actorId: Uuid,
    subject: z
      .object({
        type: z.enum(['task', 'agent_run', 'pull_request', 'design_brief', 'capability_request']),
        id: Uuid,
      })
      .strict(),
    summary: z.string(),
  })
  .strict()
  .meta({ id: 'TimelineItem' });
/** Newest first; `nextCursor` loads older items. */
export const TimelinePage = pageOf(TimelineItem).meta({ id: 'TimelinePage' });

// ------------------------------------------------------------------ link candidates (WORK-004)
/**
 * Search for records a requirement can be linked to. `q` matches titles and names, a pull
 * request number (`42` or `#42`), and revision prefixes (head or merge commit, contract digest,
 * content hash). A cursor is bound to the requirement, type and query it came from.
 */
export const RequirementLinkCandidateQuery = z
  .object({
    type: RequirementSubjectType,
    q: z.string().trim().max(200).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
  .meta({ id: 'RequirementLinkCandidateQuery' });
export const RequirementLinkCandidate = z
  .object({
    subjectType: RequirementSubjectType,
    id: Uuid,
    /** What a person recognises the record by (task title, `#42`, `App: Interface 1.2.0`). */
    title: z.string(),
    /** Secondary facts: branch and short commit, origin, protocol and digest prefix. */
    detail: z.string(),
    /** State, status or lifecycle; null for evidence, which has none. */
    status: z.string().nullable(),
    /** Created, opened, observed or published: the order of the list, newest first. */
    at: Timestamp,
    /** Set when the record is already linked directly to this requirement. */
    linkId: Uuid.nullable(),
    /**
     * True when the record already reaches the trace through a linked record (a pull request
     * of a linked task, evidence on a linked task, its runs or pull requests). It can still be
     * linked directly; `linkId` stays null until it is.
     */
    inherited: z.boolean(),
  })
  .strict()
  .meta({ id: 'RequirementLinkCandidate' });
/** Newest first; `nextCursor` loads older candidates. */
export const RequirementLinkCandidatePage = pageOf(RequirementLinkCandidate).meta({
  id: 'RequirementLinkCandidatePage',
});

// ------------------------------------------------------------------ blocker impact (WORK-001)
const ImpactTask = z
  .object({ id: Uuid, title: z.string(), state: TaskState, projectId: Uuid })
  .strict();
/** What holds the work: an open task others depend on, or an open capability request. */
export const ImpactBlocker = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('task'),
        task: ImpactTask.extend({ projectName: z.string() }).strict(),
      })
      .strict(),
    z
      .object({
        kind: z.literal('capability_request'),
        request: z
          .object({
            id: Uuid,
            title: z.string(),
            state: z.string(),
            providerProjectId: Uuid,
            providerProjectName: z.string(),
          })
          .strict(),
      })
      .strict(),
  ])
  .meta({ id: 'ImpactBlocker' });
export const BlockerImpactItem = z
  .object({
    blocker: ImpactBlocker,
    nextAction: z.string(),
    owner: ActionOwner,
    /** Open tasks that wait on the blocker directly. */
    directTasks: z.number().int().min(0),
    /**
     * Distinct open tasks held up, directly or through task dependencies (each counted once
     * however many paths reach it).
     */
    downstreamTasks: z.number().int().min(0),
    /** Up to 50 of those tasks, nearest first. */
    downstream: z.array(ImpactTask),
    /** Distinct projects of the downstream tasks. */
    projects: z.array(z.object({ id: Uuid, name: z.string() }).strict()),
    /** Open tasks for which this is the only open dependency or capability request left. */
    soleBlockerTasks: z.number().int().min(0),
    /** Up to 50 of those tasks. */
    soleBlocker: z.array(ImpactTask),
    /** True when the traversal stopped at its depth or size bound: counts are lower bounds. */
    partial: z.boolean(),
  })
  .strict()
  .meta({ id: 'BlockerImpactItem' });
export const BlockerImpact = z
  .object({
    companyId: Uuid,
    /** Most downstream work first. */
    items: z.array(BlockerImpactItem),
    /** True when any item is partial, or the company's open dependencies exceeded the read bound. */
    partial: z.boolean(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'BlockerImpact' });

// ------------------------------------------------------------------ coding setup (RUN-013)
export const CodingSetupStepKey = z.enum([
  'application',
  'repository_registered',
  'repository_verified',
  'github_connection',
  'coding_employee',
  'execution_policy',
  'ready_task',
  'run_preview',
  /** After the first coding run (ADR-0094): its outcome, linked to the run and its evidence. */
  'inspect_result',
  /** A person accepts the result or requests changes; who may is the one review rule. */
  'review_decision',
  /** Project activation (PRD): the first human acceptance of a deliverable of this project. */
  'first_deliverable_accepted',
]);
/**
 * `done`: observed in the records. `todo`: missing; `nextAction` says what to do. `waiting`: an
 * earlier step must be done first. `not_applicable`: not needed here (a local git repository
 * needs no GitHub connection).
 */
export const CodingSetupStepState = z.enum(['done', 'todo', 'waiting', 'not_applicable']);
export const CodingSetupActionKind = z.enum([
  'register_application',
  'register_repository',
  'verify_repository',
  'connect_github',
  'configure_employee',
  'edit_policy',
  'create_task',
  'prepare_task',
  'start_run',
  'inspect_run',
  'review_task',
  'reassign_reviewer',
  /** ADR-0098: the project's hard spend limit is used up; its spend-limit control. */
  'raise_spend_limit',
]);
/** The records a step was judged on; the web links each to its page. */
export const CodingSetupSubject = z
  .object({
    type: z.enum([
      'company',
      'project',
      'application',
      'repository',
      'connection',
      'agent',
      'task',
      'run',
      /** The task's evidence tab (`id` is the task). */
      'task_evidence',
      /** A pull request; `taskId` is the task whose page lists it. */
      'pull_request',
    ]),
    id: Uuid,
    /** For a repository: the application it belongs to (its page lists the repository). */
    applicationId: Uuid.optional(),
    /** For a pull request: the task whose page shows it. */
    taskId: Uuid.optional(),
    /** ADR-0098: for a task to start: the AI employee the run preview passed for. */
    agentId: Uuid.optional(),
  })
  .strict();
/** A record a step's evidence refers to, by name ("Run of Cody", "Pull request #12"). */
export const CodingSetupLink = z
  .object({ label: z.string(), subject: CodingSetupSubject })
  .strict();
export const CodingSetupStep = z
  .object({
    key: CodingSetupStepKey,
    title: z.string(),
    state: CodingSetupStepState,
    /** What was observed, in words (never assumed). */
    evidence: z.string(),
    /** When the evidence was observed, where the record says (a repository verification). */
    observedAt: Timestamp.nullable(),
    subject: CodingSetupSubject.nullable(),
    /** Further records the evidence names: the run, its pull request, the evidence (ADR-0094). */
    links: z.array(CodingSetupLink),
    nextAction: z
      .object({
        kind: CodingSetupActionKind,
        label: z.string(),
        /** Whether the caller's role may take it; otherwise `label` says who can. */
        permitted: z.boolean(),
        target: CodingSetupSubject,
      })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'CodingSetupStep' });
/**
 * ADR-0098: how the first-run checklist found its task and employee. `runnable`: the preview
 * passed for that pair. `blocked`: no evaluated pair passed; the pair shown is the one with the
 * fewest blocking reasons. `complete` is false when the bound stopped the search before every
 * candidate pair was judged; the founder can then ask for a specific task (`?task=`).
 */
export const CodingSetupPairing = z
  .object({
    outcome: z.enum(['runnable', 'blocked']),
    taskId: Uuid,
    agentId: Uuid,
    repositoryId: Uuid.nullable(),
    /** The task the caller asked to be checked (`?task=`), or null for the search. */
    requestedTaskId: Uuid.nullable(),
    /** Previews run for this answer, and task-employee pairs that were candidates. */
    evaluated: z.number().int().nonnegative(),
    candidates: z.number().int().nonnegative(),
    complete: z.boolean(),
    /** Other ready tasks naming one of the project's repositories, to check instead. */
    alternatives: z.array(z.object({ id: Uuid, title: z.string() }).strict()),
    /**
     * ADR-0106: the scan this answer belongs to, across "Check more pairs" pages. `checked`:
     * previews run in the scan so far, this page included; `judged`: candidate pairs judged so
     * far (a preview, or skipped by a task or employee blocker already seen). Optional so a
     * client reads a server from before ADR-0106.
     */
    checked: z.number().int().nonnegative().optional(),
    judged: z.number().int().nonnegative().optional(),
    /** This answer continues an earlier page of the same scan. */
    continued: z.boolean().optional(),
    /**
     * The continuation asked for no longer matched the candidates (a task, an assignment, an
     * employee or the policy changed), so this answer is a fresh scan from the first pair.
     */
    restarted: z.boolean().optional(),
    /**
     * Signed position to continue the scan from (`?cursor=`), bound to the tenant, the project
     * and the requested task; null when the scan found a runnable pair or judged every candidate.
     */
    cursor: z.string().nullable().optional(),
  })
  .strict()
  .meta({ id: 'CodingSetupPairing' });
export const CodingSetupQuery = z
  .object({ task: Uuid.optional(), cursor: z.string().min(1).max(4096).optional() })
  .strict()
  .meta({ id: 'CodingSetupQuery' });
export const CodingSetup = z
  .object({
    projectId: Uuid,
    companyId: Uuid,
    /** Steps in order, from the prerequisites through the first accepted deliverable. */
    steps: z.array(CodingSetupStep),
    /** Every prerequisite (through `run_preview`) is done: a coding run can start now. */
    ready: z.boolean(),
    /** The project's first coding run (workspace_write) that succeeded; null before it. */
    firstSuccessfulRun: z
      .object({ id: Uuid, taskId: Uuid, endedAt: Timestamp })
      .strict()
      .nullable(),
    /**
     * Project activation (PRD, ADR-0094): the first transition of one of this project's tasks to
     * accepted by a person. A succeeded run, passing checks or an opened pull request never set it.
     * `run` and `pullRequest` are named only when the acceptance receipt records that the
     * reviewer reviewed them (`attribution: receipt`); an acceptance without a receipt (made
     * before receipts were kept) still activates the project, with `attribution: unspecified`.
     */
    activation: z
      .object({
        taskId: Uuid,
        taskTitle: z.string(),
        transitionId: Uuid,
        acceptedAt: Timestamp,
        acceptedBy: Uuid,
        attribution: z.enum(['receipt', 'unspecified']),
        runId: Uuid.nullable(),
        pullRequest: z
          .object({ id: Uuid, number: z.number().int(), headSha: z.string() })
          .strict()
          .nullable(),
      })
      .strict()
      .nullable(),
    /**
     * ADR-0098: the task and AI employee the `run_preview` step was judged on, found by running
     * the authoritative run preview over a bounded set of ready tasks and same-company employees.
     * Null once a coding run has started (ADR-0094 judges progress on that run) or when there is
     * no ready task with a repository and no active employee who can change code. Optional so
     * a client reads a server from before ADR-0098 (absent: no pairing is offered).
     */
    pairing: CodingSetupPairing.nullable().optional(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CodingSetup' });
