import { z } from 'zod';
import { RUN_OUTCOMES, RUN_STATES } from '@aicos/domain';
import { pageOf, Timestamp, Uuid, Version } from './common.js';
import { CriterionAssessment, RunUsage, TaskState } from './runtime.js';
import { FILE_START_REFUSALS, FileStartLastTest, RunStartFromFiles } from './file-start.js';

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
    /**
     * ADR-0111: how a superseded requirement was superseded; null while it is open. `replaced`
     * has a successor, `dropped` has none, `unspecified` was superseded before either was kept.
     */
    supersession: z.enum(['replaced', 'dropped', 'unspecified']).nullable(),
    /** ADR-0111: the reason given when it was replaced or dropped; null otherwise. */
    supersessionReason: z.string().nullable(),
    /** ADR-0111: on a successor, the requirement it replaces. */
    replacesId: Uuid.nullable(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Requirement' });
/** ADR-0111: a requirement named from another record (its predecessor or successor). */
export const RequirementRef = z
  .object({ id: Uuid, key: z.string(), statement: z.string(), status: RequirementStatus })
  .strict()
  .meta({ id: 'RequirementRef' });
const SupersessionReason = z.string().trim().min(1).max(2000);
/**
 * ADR-0111: supersede a requirement, with a reason. `replace` creates its successor (a new
 * draft requirement of the same project, with its own key) in the same transaction; `drop`
 * leaves none. Changing status to superseded any other way is refused.
 */
export const RequirementSupersede = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('replace'),
        reason: SupersessionReason,
        statement: z.string().trim().min(1).max(2000),
        rationale: z.string().trim().max(5000).default(''),
      })
      .strict(),
    z.object({ kind: z.literal('drop'), reason: SupersessionReason }).strict(),
  ])
  .meta({ id: 'RequirementSupersede' });
export const RequirementSupersedeResult = z
  .object({ requirement: Requirement, successor: Requirement.nullable() })
  .strict()
  .meta({ id: 'RequirementSupersedeResult' });
/**
 * ADR-0121: whether a task linked to the predecessor can be carried forward to its agreed
 * successor. Only an unstarted task of the successor's project can: proposed or ready, never
 * run, with no active run intent (`launch_authorized`). `task_state` covers running, in review,
 * accepted, failed, blocked and cancelled tasks.
 */
export const CarryForwardEligibility = z
  .enum(['eligible', 'other_project', 'task_state', 'has_run', 'launch_authorized'])
  .meta({ id: 'CarryForwardEligibility' });
/** ADR-0121: one recorded decision to carry tasks forward (immutable). */
export const RequirementCarryForwardRecord = z
  .object({
    id: Uuid,
    predecessorId: Uuid,
    /** The predecessor's and the successor's versions when the decision was made. */
    predecessorVersion: Version,
    successorId: Uuid,
    successorVersion: Version,
    taskIds: z.array(Uuid),
    createdBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RequirementCarryForwardRecord' });
/**
 * ADR-0126: a fresh backlog task created on the successor for a task of the predecessor that
 * could no longer be carried forward (immutable). The new task starts with only what the person
 * confirmed; the predecessor task keeps its runs, evidence, approvals and acceptance.
 */
export const TaskFollowUp = z
  .object({
    id: Uuid,
    /** The new task. */
    taskId: Uuid,
    taskTitle: z.string(),
    /** The task of the replaced requirement it follows. */
    predecessorTaskId: Uuid,
    requirementId: Uuid,
    /** The successor's version when the follow-up was created. */
    requirementVersion: Version,
    predecessorRequirementId: Uuid,
    createdBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'TaskFollowUp' });
/**
 * ADR-0126: what the person saw and confirmed for the new task. `If-Match` carries the
 * successor's version; idempotent with `Idempotency-Key`.
 */
export const TaskFollowUpCreate = z
  .object({
    predecessorTaskId: Uuid,
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(10000).default(''),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  })
  .strict()
  .meta({ id: 'TaskFollowUpCreate' });
/** ADR-0126: the predecessor task's latest acceptance, for reference (from its receipt). */
const FollowUpSourceAcceptance = z
  .object({
    kind: z.enum(['recorded', 'workflow', 'historical']),
    acceptedAt: Timestamp,
    acceptedBy: Uuid,
    taskVersion: z.number().int().nullable(),
    evidenceBasis: z.enum(['cited', 'none_cited', 'not_stated']).nullable(),
    citedEvidenceIds: z.array(Uuid),
    pullRequestNumber: z.number().int().nullable(),
    pullRequestHeadSha: z.string().nullable(),
    pullRequestSelection: z.enum(['reviewed', 'none_reviewed', 'not_stated']).nullable(),
  })
  .strict();
const CarryForwardRequirement = z
  .object({
    id: Uuid,
    key: z.string(),
    statement: z.string(),
    status: RequirementStatus,
    version: Version,
  })
  .strict();
/**
 * ADR-0121: on a successor, the tasks still linked to the requirement it replaces (and not yet to
 * it), each with whether it can be carried forward, and the decisions recorded so far.
 * `predecessor` is null when the requirement replaces none.
 */
export const RequirementCarryForward = z
  .object({
    successor: CarryForwardRequirement,
    predecessor: CarryForwardRequirement.nullable(),
    candidates: z.array(
      z
        .object({
          taskId: Uuid,
          title: z.string(),
          state: TaskState,
          projectId: Uuid,
          eligibility: CarryForwardEligibility,
          /** ADR-0126: what a follow-up starts from (the person edits it before saving). */
          description: z.string(),
          acceptanceCriteria: z.array(z.string()),
          /** The task's latest acceptance, when it was ever accepted. */
          acceptance: FollowUpSourceAcceptance.nullable(),
          /** The follow-up already created on this successor for this task, if any. */
          followUp: z.object({ taskId: Uuid, title: z.string() }).strict().nullable(),
        })
        .strict(),
    ),
    records: z.array(RequirementCarryForwardRecord),
    /** ADR-0126: follow-up tasks created on this successor, oldest first. */
    followUps: z.array(TaskFollowUp),
  })
  .strict()
  .meta({ id: 'RequirementCarryForward' });
/**
 * ADR-0121: link these unstarted tasks of the predecessor to this agreed successor as well.
 * `If-Match` carries the successor's version; the predecessor links stay.
 */
export const RequirementCarryForwardCreate = z
  .object({
    taskIds: z
      .array(Uuid)
      .min(1)
      .max(100)
      .refine((v) => new Set(v.map((x) => x.toLowerCase())).size === v.length, {
        message: 'each task once',
      }),
  })
  .strict()
  .meta({ id: 'RequirementCarryForwardCreate' });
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
        /** ADR-0111: the requirement that replaced this one, if any. */
        replacedBy: RequirementRef.nullable(),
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
/**
 * ADR-0111: how far the reviewer of a linked task's latest acceptance assessed that task's own
 * acceptance criteria, from the immutable receipt and its criterion-evidence rows. `assessed`:
 * every criterion recorded as supported; `unassessed`: at least one left unassessed;
 * `not_recorded`: the acceptance recorded no assessment (earlier receipts, the workflow, or a
 * reviewer who did not give one). Coverage of the task's criteria, not proof of the requirement.
 */
export const CriterionCoverage = z
  .object({
    state: z.enum(['assessed', 'unassessed', 'not_recorded']),
    criteria: z.number().int().nonnegative(),
    supported: z.number().int().nonnegative(),
    unassessed: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'CriterionCoverage' });
/** ADR-0111: the linked accepted tasks by criterion coverage, and the criteria they total. */
export const CriterionCoverageSummary = z
  .object({
    acceptances: z.number().int().nonnegative(),
    fullyAssessed: z.number().int().nonnegative(),
    withUnassessed: z.number().int().nonnegative(),
    notRecorded: z.number().int().nonnegative(),
    criteriaSupported: z.number().int().nonnegative(),
    criteriaUnassessed: z.number().int().nonnegative(),
  })
  .strict()
  .meta({ id: 'CriterionCoverageSummary' });
export const RequirementTrace = z
  .object({
    requirement: Requirement,
    /** ADR-0111: the requirement this one replaces, and the one that replaced it. */
    predecessor: RequirementRef.nullable(),
    successor: RequirementRef.nullable(),
    status: TraceStatus,
    acceptanceCitations: AcceptanceCitationSummary,
    criterionCoverage: CriterionCoverageSummary,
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
              /** ADR-0111: the counts `criterionAssessments` amounts to. */
              criterionCoverage: CriterionCoverage,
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
  /**
   * ADR-0108: every coding run so far belongs to a cancelled task and nothing was accepted yet;
   * the pair scan resumed, and this opens the next task to run (its target), or the project's
   * tasks when none can start.
   */
  'choose_task',
  /**
   * ADR-0133: the first coding run failed and its task is failed: move the task back to Ready
   * (the task transition, held to `recovery.taskVersion`).
   */
  'retry_task',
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
    /**
     * ADR-0114: for a task to start: the repository the checklist judged it on. The start sends it
     * back, so a repository changed on the task since is refused rather than run unseen.
     */
    repositoryId: Uuid.optional(),
    /**
     * ADR-0175: for a task to start: continue from this unpublished attempt's files, exactly as the
     * checklist read them. The preview opens on that attempt (never a newer one) and the start
     * re-checks its terminal event and manifest.
     */
    startFrom: RunStartFromFiles.optional(),
  })
  .strict();
/** A record a step's evidence refers to, by name ("Run of Cody", "Pull request #12"). */
export const CodingSetupLink = z
  .object({ label: z.string(), subject: CodingSetupSubject })
  .strict();
/**
 * ADR-0133: the next task action beside a failed coding run, derived from the task's state and
 * version, the caller's role and any active run authorization. `move_to_ready`: the task failed
 * and waits for nothing; the transition is held to `taskVersion`. `start_run`: the task is
 * already Ready (a refused dispatch restored it, or someone retried it); open its run preview.
 * `await_authorization`: an authorized start waits for `waitsFor`; when that is accepted it moves
 * the task to Ready and starts the run itself, so neither move nor start is offered now. The
 * failed run stays inspectable in every case.
 */
export const CodingSetupRecovery = z
  .object({
    kind: z.enum(['move_to_ready', 'start_run', 'await_authorization']),
    taskId: Uuid,
    taskTitle: z.string(),
    taskState: TaskState,
    taskVersion: Version,
    failedRunId: Uuid,
    /** Whether the caller's role may take the action (always false for await_authorization). */
    permitted: z.boolean(),
    /** The first open work the task waits for, or null. */
    waitsFor: z.object({ taskId: Uuid, title: z.string() }).strict().nullable(),
    /** The task's active, unexpired run authorization, or null. */
    authorization: z
      .object({
        intentId: Uuid,
        agentName: z.string(),
        /** The task version it was authorized for; any change of the task voids it. */
        taskVersion: Version,
        expiresAt: Timestamp,
        /** It still matches the task: it starts the run itself when the dependencies clear. */
        current: z.boolean(),
        /** ADR-0175: the attempt whose files it starts from (ADR-0170), or null: a clean run. */
        startsFrom: RunStartFromFiles.nullable().optional(),
      })
      .strict()
      .nullable(),
    /**
     * ADR-0175: whether a fresh run can continue from the failed run's final files, from the
     * file-source resolver (ADR-0161). Null when the attempt left nothing to continue from (it
     * wrote no file, never prepared a working copy, opened a pull request, or continued one).
     */
    continueFrom: z
      .object({
        runId: Uuid,
        eligible: z.boolean(),
        /** Why its files cannot be used (an unresolved publication, a damaged artifact, …). */
        refusal: z
          .object({ code: z.enum(FILE_START_REFUSALS), message: z.string() })
          .strict()
          .nullable(),
        /** What a start pins when eligible: its terminal event and manifest digest. */
        pin: RunStartFromFiles.nullable(),
        /** The attempt recorded that its publication was withheld (ADR-0169). */
        withheld: z.boolean(),
        /** Final changed paths, of which deletions. */
        files: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
        totalBytes: z.number().int().nonnegative(),
        /** The attempt's final test result before it ended. */
        lastTest: FileStartLastTest.nullable(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .meta({ id: 'CodingSetupRecovery' });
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
    /** ADR-0133: on `inspect_result` after a failed coding run; absent otherwise. */
    recovery: CodingSetupRecovery.nullable().optional(),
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
  .object({
    task: Uuid.optional(),
    cursor: z.string().min(1).max(4096).optional(),
    /**
     * ADR-0187: `all` looks for other work: the scan over every ready task instead of following
     * the project's Next task.
     */
    scan: z.enum(['all']).optional(),
  })
  .strict()
  .meta({ id: 'CodingSetupQuery' });
/**
 * ADR-0187: the project's Next task (ADR-0182) as the first-run checklist treats it. Before a
 * delivery attempt is underway, a chosen task that names one of the project's repositories is
 * what steps 1–8 judge (`followed`). Not followed: `requested`, another task was asked for
 * (`?task=`); `other_work`, the caller looks for other work (`?scan=all`); `delivery`, a coding
 * attempt is underway and the checklist follows its evidence and review; `not_coding`, the
 * chosen task names no repository of an application the project owns. ADR-0191: `not_coding` is
 * now a task naming no repository at all (its employee is found by the Next task's
 * repository-free check); `repository_outside_project`, one naming another project's repository.
 */
export const CodingSetupNextTask = z
  .object({
    taskId: Uuid,
    title: z.string(),
    /** The choice's compare-and-set version (`ProjectNextTask.version`). */
    version: z.number().int().positive(),
    followed: z.boolean(),
    notFollowed: z
      .enum(['requested', 'other_work', 'delivery', 'not_coding', 'repository_outside_project'])
      .nullable(),
  })
  .strict()
  .meta({ id: 'CodingSetupNextTask' });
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
     * Null once a coding run has started (ADR-0094 judges progress on that run; ADR-0108: unless
     * every attempt so far was cancelled before activation, when the scan resumes) or when there is
     * no ready task with a repository and no active employee who can change code. Optional so
     * a client reads a server from before ADR-0098 (absent: no pairing is offered).
     */
    pairing: CodingSetupPairing.nullable().optional(),
    /**
     * ADR-0108: the project's first coding run, whatever happened to it since (history; it is
     * never replaced by a later attempt). Null before any coding run. Optional so a client reads
     * a server from before ADR-0108.
     */
    firstCodingRun: z
      .object({
        id: Uuid,
        taskId: Uuid,
        taskTitle: z.string(),
        taskState: TaskState,
        state: z.enum(RUN_STATES),
        createdAt: Timestamp,
      })
      .strict()
      .nullable()
      .optional(),
    /**
     * ADR-0108: the task the delivery steps follow now: the accepted task once activated, else the
     * latest coding run's task unless it was cancelled. Null when there is no open attempt; if a
     * coding run exists then (every attempt was cancelled) the pair scan resumes (`rescanning`).
     */
    focusTaskId: Uuid.nullable().optional(),
    /** ADR-0108: before activation, every coding run's task was cancelled; steps 7–8 re-scan. */
    rescanning: z.boolean().optional(),
    /**
     * ADR-0114: what steps 1–4 (application, repository, verification, connection) were judged
     * on. Once a task is chosen (`requested`), found by the pair scan (`pair`), offered as the
     * ready task (`ready_task`) or has the coding run the checklist follows (`run`), they describe
     * that task's own repository; before any task (`project`) they describe the project's best
     * repository (verified on an active connection first). Optional so a client reads a server
     * from before ADR-0114.
     */
    repositoryBasis: z
      .object({
        source: z.enum(['requested', 'next_task', 'pair', 'ready_task', 'run', 'project']),
        taskId: Uuid.nullable(),
        taskTitle: z.string().nullable(),
        repositoryId: Uuid.nullable(),
      })
      .strict()
      .optional(),
    /**
     * ADR-0187: the project's Next task and whether these steps follow it; null when none is
     * chosen. Optional so a client reads a server from before ADR-0187.
     */
    nextTask: CodingSetupNextTask.nullable().optional(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CodingSetup' });
