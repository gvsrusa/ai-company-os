import { z } from 'zod';
import { ReliabilitySummary } from './signals.js';
import { pageOf, Timestamp, Uuid, Version } from './common.js';

// ------------------------------------------------------------------ approval center (OPS-003)
export const ApprovalKind = z.enum([
  'change_proposal',
  'access_grant',
  'capability_decision',
  'capability_verification',
  'task_review',
  /** A gated high-risk action (approval_requests, ADR-0033): pending, or approved and awaiting execution. */
  'gated_action',
]);
/** One pending human decision. The decision itself is taken on the owning resource's endpoint. */
export const ApprovalItem = z
  .object({
    kind: ApprovalKind,
    id: Uuid,
    companyId: Uuid,
    title: z.string(),
    detail: z.string(),
    state: z.string(),
    requestedBy: Uuid.nullable(),
    requestedAt: Timestamp,
    /** True when the caller's role allows the decision and they did not raise it themselves. */
    canDecide: z.boolean(),
    /** Ids needed to open the resource in the UI. */
    subject: z
      .object({
        interfaceId: Uuid.nullable(),
        applicationId: Uuid.nullable(),
        taskId: Uuid.nullable(),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'ApprovalItem' });
export const ApprovalList = z
  .object({ items: z.array(ApprovalItem) })
  .strict()
  .meta({ id: 'ApprovalList' });

// ------------------------------------------------------------------ audit trail (OPS-001)
export const AuditEvent = z
  .object({
    id: Uuid,
    actorType: z.enum(['human', 'agent', 'service']),
    actorId: Uuid,
    action: z.string(),
    resourceType: z.string(),
    resourceId: Uuid.nullable(),
    correlationId: Uuid,
    metadata: z.record(z.string(), z.unknown()),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'AuditEvent' });
export const AuditEventPage = pageOf(AuditEvent).meta({ id: 'AuditEventPage' });

// ------------------------------------------------------------------ operations summary (OPS-002)
export const ProjectUsage = z
  .object({
    projectId: Uuid,
    projectName: z.string(),
    runs: z.number().int(),
    steps: z.number().int(),
    toolCalls: z.number().int(),
    promptTokens: z.number().int(),
    completionTokens: z.number().int(),
    /** Integer micro-dollars, next to tokens (OPS-002). */
    costMicros: z.number().int(),
  })
  .strict();
export const OperationsSummary = z
  .object({
    windowDays: z.number().int(),
    runsByState: z.record(z.string(), z.number().int()),
    recentFailures: z.array(
      z
        .object({
          runId: Uuid,
          taskId: Uuid,
          reason: z.string().nullable(),
          endedAt: Timestamp.nullable(),
        })
        .strict(),
    ),
    usageByProject: z.array(ProjectUsage),
    pendingApprovals: z.number().int(),
    integrations: z
      .object({
        pullRequestsNeedingRefresh: z.number().int(),
        openPullRequestsOldestObservation: Timestamp.nullable(),
        repositoriesUnverified: z.number().int(),
        repositoriesUnreachable: z.number().int(),
        webhookDeliveriesLastDay: z.number().int(),
        /** Open drift findings across the tenant's companies (LIF-010). */
        openDriftFindings: z.number().int(),
      })
      .strict(),
    /** Incidents, vulnerabilities, change failure and attestations (OPS-006). */
    reliability: ReliabilitySummary,
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'OperationsSummary' });

const Failure = z.object({ id: Uuid, error: z.string() }).strict();

export const DriftKind = z.enum([
  'api_spec_drift',
  'stale_repository',
  'stale_dependency',
  'consumer_missing_version',
]);

export const ReconciliationResult = z
  .object({
    /** The recorded run (reconciliation_runs). */
    runId: Uuid,
    pullRequests: z
      .object({
        checked: z.number().int(),
        refreshed: z.number().int(),
        failed: z.array(Failure),
      })
      .strict(),
    repositories: z
      .object({
        checked: z.number().int(),
        verified: z.number().int(),
        unreachable: z.number().int(),
        failed: z.array(Failure),
      })
      .strict(),
    /** Drift detection (LIF-010): explicit findings, never a rewrite of catalog data. */
    drift: z
      .object({
        interfacesChecked: z.number().int(),
        detected: z.number().int(),
        newFindings: z.number().int(),
        stillOpen: z.number().int(),
        noLongerDetected: z.number().int(),
        knowledgeMarkedStale: z.number().int(),
        /** Current restricted API-spec items a scheduled run could not see (ADR-0037). */
        restrictedKnowledgeNotMarked: z.number().int(),
        /** More interfaces have a source than one run compares; the rest wait for later runs. */
        interfacesTruncated: z.boolean(),
        failed: z.array(Failure),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'ReconciliationResult' });

// ------------------------------------------------------------------ schedules and runs (ADR-0037)
export const ReconciliationSchedule = z
  .object({
    companyId: Uuid,
    /** False when no schedule was stored yet (version 0). */
    configured: z.boolean(),
    intervalMinutes: z.number().int(),
    enabled: z.boolean(),
    nextRunAt: Timestamp.nullable(),
    lastRunAt: Timestamp.nullable(),
    version: z.number().int().min(0),
  })
  .strict()
  .meta({ id: 'ReconciliationSchedule' });
export const ReconciliationScheduleUpdate = z
  .object({
    intervalMinutes: z.number().int().min(15).max(10080),
    enabled: z.boolean(),
  })
  .strict()
  .meta({ id: 'ReconciliationScheduleUpdate' });

export const ReconciliationRun = z
  .object({
    id: Uuid,
    companyId: Uuid,
    scheduleId: Uuid.nullable(),
    trigger: z.enum(['schedule', 'manual']),
    actorType: z.enum(['human', 'service']),
    actorId: Uuid,
    status: z.enum(['succeeded', 'completed_with_failures']),
    counts: z.record(z.string(), z.unknown()),
    failures: z.array(
      z.object({ kind: z.string(), id: Uuid.nullable(), error: z.string() }).strict(),
    ),
    startedAt: Timestamp,
    finishedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ReconciliationRun' });
export const ReconciliationRunList = z
  .object({ items: z.array(ReconciliationRun) })
  .strict()
  .meta({ id: 'ReconciliationRunList' });

// ------------------------------------------------------------------ drift findings (LIF-010)
export const DriftFinding = z
  .object({
    id: Uuid,
    companyId: Uuid,
    kind: DriftKind,
    subjectType: z.enum(['interface', 'repository', 'dependency_edge', 'access_grant']),
    subjectId: Uuid,
    details: z.record(z.string(), z.unknown()),
    detectedAt: Timestamp,
    lastSeenAt: Timestamp,
    detectedBy: Uuid,
    resolvedAt: Timestamp.nullable(),
    resolvedBy: Uuid.nullable(),
    resolution: z.enum(['resolved', 'no_longer_detected']).nullable(),
    resolutionReason: z.string().nullable(),
    version: z.number().int(),
  })
  .strict()
  .meta({ id: 'DriftFinding' });
export const DriftFindingList = z
  .object({ items: z.array(DriftFinding), truncated: z.boolean() })
  .strict()
  .meta({ id: 'DriftFindingList' });
export const DriftFindingQuery = z
  .object({
    status: z.enum(['open', 'resolved', 'all']).default('open'),
    kind: DriftKind.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .strict()
  .meta({ id: 'DriftFindingQuery' });
export const DriftFindingResolve = z
  .object({ reason: z.string().trim().min(1).max(1000) })
  .strict()
  .meta({ id: 'DriftFindingResolve' });

// ------------------------------------------------------------------ work queue (ADR-0051)
/** Coarse kinds the queue filters by; approvals keep their own `approvalKind`. */
export const WorkQueueKind = z.enum([
  'approval',
  'task_review',
  'failed_run',
  'blocked_task',
  /** A run authorized in advance (ADR-0056) that did not start: the latest unresolved failure. */
  'failed_handoff',
  /**
   * A live production deployment whose remediation link awaits its first post-release check, or
   * whose deciding check relied on a withdrawn link (ADR-0072), or whose deciding check failed
   * with no recovery action in hand (ADR-0076; link anchor `recovery`).
   */
  'verification_due',
  /**
   * A consumer migration whose task was accepted (or cancelled, where removal is possible) but
   * which is still open (ADR-0086): its completion form waits, and it blocks retirement.
   */
  'migration_ready',
  /**
   * The live production deployment's bound staging evidence stopped holding after promotion
   * (ADR-0089): a later staging check or a link withdrawal. Until the release is superseded or a
   * production check addresses that exact invalidation.
   */
  'staging_invalidated',
  /**
   * An open task whose named reviewer can no longer decide its review (ADR-0094): suspended,
   * gone, or in a role without `task.review`. Owners and admins; link anchor `reviewer`.
   */
  'reviewer_unavailable',
  /**
   * A generated plan draft that is ready for a decision (ADR-0095): to its creator while they may
   * apply it, otherwise to owners and admins; until it is applied, or the recipient dismisses
   * that draft version. Links to the exact draft on its objective (`link.draftId`).
   */
  'plan_ready',
  /**
   * A live run whose current outcome check is `unknown` (ADR-0093, ADR-0104): the execution
   * service is unreachable or has no history of its workflow. Owners only, the people who may
   * close it (ADR-0097); one item per run, linking to the run's outcome (`outcome`). A healthy
   * check, recovery, the run ending or an owner's closure removes it.
   */
  'run_outcome_unknown',
  /**
   * ADR-0103: a plan whose generation failed (worker, dispatch or reconciliation), with the
   * recorded reason; same routing as `plan_ready`. Until it is generated again (or a newer plan
   * for the same objective and project exists), or the recipient dismisses that draft version.
   */
  'plan_failed',
  /**
   * ADR-0112: a successful run sent back for changes (in review → ready) whose replacement run
   * has not started. Identified by that rework transition (`transitionId`); to the reviewed
   * run's human initiator, else the task's creator, else owners and admins, while they hold
   * `run.start`. A run queued on that feedback (not refused at dispatch), the task leaving
   * Ready, a newer rework or an actionable failed handoff for the task removes it. Link anchor
   * `rework`: the task's run preview.
   */
  'rework_requested',
  /**
   * ADR-0117: a capability request in `needs_clarification` whose provider question waits for
   * the person who asked (`requested_by`), while they are an active member who may record the
   * answer (`catalog.write`). Never routed to anyone else: a suspended requester's question waits
   * for their reinstatement. Identified by the clarification decision (`question.decisionId`);
   * answering or cancelling removes it. Link anchor `answer`: the request's next-step form.
   */
  'capability_question',
  /**
   * ADR-0130: a provider question whose holder can no longer answer it (suspended, gone, not yet
   * joined, or in a role that cannot write the catalog), the same `questionStranded` check as
   * ADR-0125. Owners only, who may recover it to an eligible teammate; recovering it grants no
   * authority to answer. Identified by the question, its assignment and the loss of eligibility
   * (`question.stranded`). Reinstatement, recovery, an answer or a cancellation removes it. Link
   * anchor `question`: the request's provider-question panel.
   */
  'capability_question_stranded',
  /**
   * ADR-0158: an open GitHub Issues sync conflict, which stops further sync of its link until a
   * person keeps one side. Owners and admins (`tracker.resolve`); one item per stored conflict
   * (its id is the item's identity, so a later conflict on the same link is a new item with its
   * own waiting time). Resolving it removes the item. Link anchor `tracker_conflict`: that
   * conflict's side-by-side versions on the task's evidence tab.
   */
  'tracker_conflict',
  /**
   * ADR-0163: a reviewer's question about one cited record of a task in review, for the teammate
   * it was asked of while they are an active owner, admin or member. One item per open question
   * (its id is the item's identity). Answering, the reviewer withdrawing it, or the review ending
   * or changing hands removes it. Answering conveys no approval authority. Link anchor
   * `review_question`: the question and its answer form on the task page.
   */
  'review_question',
  /**
   * ADR-0174: a run authorized in advance whose authorization expired while the work it waits for
   * is still open: an active intent with no bound run, past its expiry, on an open task with an
   * open dependency. Derived on every read (nothing is recorded); same routing as
   * `failed_handoff`. Renewing (with the intent id), cancelling, the blocker clearing or the task
   * closing removes it. Link anchor `handoff`: the task's authorization form.
   */
  'authorization_expired',
  /**
   * ADR-0181: a corrected (superseded or invalidated) knowledge version with accepted work nobody
   * has reviewed for its current correction: the ADR-0173 rows (the acceptance's own reviewed run
   * has a committed receipt of the version, accepted before the correction) with no ADR-0176
   * decision for the current lineage head. One item per version (`record.id`), shown only when the
   * reader can read the whole lineage, to roles that may decide (`task.write`); the count is in
   * `knowledgeCorrection`. A decision by anyone removes that acceptance; a later correction
   * (a new head, or the head invalidated) reopens it. Derived on every read; never pushed. Link
   * anchor `accepted_work`: the version's undecided "Accepted work to revisit" rows.
   */
  'knowledge_correction',
]);
/** Who may act on an item: the caller in person, or anyone holding at least this role. */
export const WorkQueueActor = z.discriminatedUnion('type', [
  z.object({ type: z.literal('you') }).strict(),
  z.object({ type: z.literal('role'), role: z.enum(['owner', 'admin', 'member']) }).strict(),
]);
/** Where the decision is taken: a record and, when it has one, the tab of that record's page. */
export const WorkQueueLink = z
  .object({
    resource: z.enum([
      'task',
      'interface',
      'application',
      'capability_request',
      'approval_request',
      'deployment',
      'objective',
      /** ADR-0104: a task run's page. */
      'run',
      /** ADR-0181: a knowledge version's page (under its company, `companyId`). */
      'knowledge',
    ]),
    id: Uuid,
    /** ADR-0158: `evidence` is a task's evidence tab (its issue tracker section). */
    tab: z.enum(['proposals', 'access', 'lifecycle', 'evidence']).nullable(),
    /**
     * A section of the record's page to land on (`handoff`: the task's start/authorize action;
     * `verification`: the deployment's post-release checks, where a check is recorded or corrected;
     * `recovery`: the recovery of a deployment whose deciding check failed, ADR-0076;
     * `migration`: the item's consumer migration, with its completion form, on the interface's
     * lifecycle tab, ADR-0086; `reviewer`: the task's reviewer assignment, ADR-0094; `plan`:
     * the objective's task plan showing `draftId`, ADR-0095; `outcome`: a run's unknown outcome,
     * with its cancellation and closure controls, ADR-0104; `rework`: the task's run preview,
     * opened on the reviewed run's employee, ADR-0112).
     */
    anchor: z
      .enum([
        'handoff',
        'verification',
        'recovery',
        'migration',
        'reviewer',
        'plan',
        'outcome',
        'rework',
        /** ADR-0117: a capability request's next-step form, where the requester answers. */
        'answer',
        /** ADR-0130: a capability request's provider-question panel, with its recovery. */
        'question',
        /** ADR-0158: one tracker conflict's versions and resolution on the task's evidence tab. */
        'tracker_conflict',
        /** ADR-0163: one review question and its answer form on the task page. */
        'review_question',
        /** ADR-0181: a knowledge version's undecided "Accepted work to revisit" rows. */
        'accepted_work',
      ])
      .nullable(),
    /** ADR-0095: the plan draft to open on an `objective` (anchor `plan`). */
    draftId: Uuid.optional(),
    /** ADR-0181: the company of a `knowledge` link (its page lives under the company). */
    companyId: Uuid.optional(),
    /** ADR-0181: a `knowledge` link opened from a project-filtered queue: that project's rows. */
    projectId: Uuid.optional(),
  })
  .strict();
/** One thing the caller can act on now, across every company of the tenant. */
export const WorkQueueItem = z
  .object({
    kind: WorkQueueKind,
    /** Set for kind `approval`: which approval-center item this is. */
    approvalKind: ApprovalKind.nullable(),
    record: z
      .object({
        type: z.enum([
          'task',
          'change_proposal',
          'access_grant',
          'capability_request',
          'approval_request',
          'deployment',
          'consumer_migration',
          'plan_draft',
          'agent_run',
          /** ADR-0158: a stored GitHub Issues sync conflict (its title is the task's). */
          'tracker_conflict',
          /** ADR-0163: a reviewer's question to a teammate (its title is the task's). */
          'review_question',
          /** ADR-0181: a corrected knowledge version (its title is the version's). */
          'knowledge_item',
        ]),
        id: Uuid,
        title: z.string(),
      })
      .strict(),
    detail: z.string(),
    company: z.object({ id: Uuid, name: z.string() }).strict(),
    project: z.object({ id: Uuid, name: z.string() }).strict().nullable(),
    actor: WorkQueueActor,
    /** The failed run behind a `failed_run` item, or the run of a `run_outcome_unknown` one. */
    runId: Uuid.nullable(),
    waitingSince: Timestamp,
    link: WorkQueueLink,
    /** The evidence the item is about, when it is another record (ADR-0089: the staging check). */
    evidenceLink: WorkQueueLink.optional(),
    /**
     * ADR-0095: a `plan_ready` item's draft version, sent as If-Match to dismiss it; for a
     * `plan_failed` item (ADR-0103) also to generate it again.
     */
    dismissVersion: z.number().int().positive().optional(),
    /**
     * ADR-0145: a `plan_ready` item's review assignment revision (0: never handed off), sent
     * with `dismissVersion` so a dismissal binds to the handoff the reader saw.
     */
    dismissRevision: z.number().int().min(0).optional(),
    /**
     * ADR-0098: the stranded person whose work this is, when a `failed_run` or `blocked_task`
     * item fell to owners and admins because that person can no longer act on it (`as`: they
     * started the latest run, created the task, or blocked it). Naming them grants nothing.
     */
    routedFrom: z
      .object({
        userId: Uuid,
        as: z.enum(['run_initiator', 'task_creator', 'blocker']),
        reason: z.enum([
          'not_a_member',
          'suspended',
          'invited',
          'role_cannot_review',
          /** ADR-0112: a `rework_requested` item's person whose role cannot start runs. */
          'role_cannot_start_runs',
        ]),
      })
      .strict()
      .optional(),
    /**
     * ADR-0098: the blocking transition a `blocked_task` item stands for; ADR-0112: the rework
     * transition (in review → ready) a `rework_requested` item stands for.
     */
    transitionId: Uuid.optional(),
    /**
     * ADR-0112: what a `rework_requested` item asks for, from the rework transition itself. The
     * note is untrusted reviewer text: show it as text, never run it. `dispatchRefused`: the
     * last replacement run for this feedback was refused at dispatch, with its reason.
     */
    rework: z
      .object({
        reviewerUserId: Uuid,
        note: z.string(),
        reviewedRunId: Uuid.nullable(),
        /** The reviewed run's employee, preselected in the run preview when still active. */
        agentId: Uuid.nullable(),
        evidence: z.array(
          z
            .object({
              id: Uuid,
              evidenceType: z.string(),
              origin: z.string(),
              observedAt: Timestamp.nullable(),
            })
            .strict(),
        ),
        continueFrom: z
          .object({ pullRequestId: Uuid, number: z.number().int(), headSha: z.string() })
          .strict()
          .nullable(),
        dispatchRefused: z.string().nullable(),
      })
      .strict()
      .optional(),
    /**
     * ADR-0117: a `capability_question` item's current question: the clarification decision
     * that asked it (the item's identity; a later question is a new one), its text (untrusted
     * provider text: show it as text, never run it), who asked and when, and the two projects.
     */
    question: z
      .object({
        decisionId: Uuid,
        text: z.string(),
        askedBy: Uuid,
        askedAt: Timestamp,
        requesterProject: z.object({ id: Uuid, name: z.string() }).strict(),
        providerProject: z.object({ id: Uuid, name: z.string() }).strict(),
        /** ADR-0125: the person who asked for the capability (they keep that role). */
        requestedBy: Uuid.optional(),
        /**
         * ADR-0125: how the question reached the caller when it was handed to them: who assigned
         * it, from whom, why and when (`handoff` by its holder, `recovery` by an owner). Null
         * while the requester holds it.
         */
        assignment: z
          .object({
            id: Uuid,
            kind: z.enum(['handoff', 'recovery']),
            assignedBy: Uuid,
            from: Uuid,
            reason: z.string(),
            assignedAt: Timestamp,
          })
          .strict()
          .nullable()
          .optional(),
        /**
         * ADR-0130: a `capability_question_stranded` item's holder and why they cannot answer:
         * the reason, their open suspension (null for other reasons), when eligibility was lost
         * where recorded, and how many teammates could receive the question now (0: nobody; an
         * owner must reinstate or invite someone first).
         */
        stranded: z
          .object({
            holder: Uuid,
            reason: z.enum(['not_a_member', 'suspended', 'invited', 'role_cannot_answer']),
            suspensionId: Uuid.nullable(),
            since: Timestamp.nullable(),
            eligibleRecipients: z.number().int().min(0),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    /**
     * ADR-0104: a `run_outcome_unknown` item's current observation. `unknownSince` is when the
     * outcome first became unknown in this episode (null: before this was recorded); rechecks
     * move `lastCheckedAt`, `checks` and `checkRevision` (the revision a closure confirms), not
     * the item. `fenced`: the run's cancellation is committed, so an owner may close it.
     */
    outcome: z
      .object({
        workflowStatus: z.enum(['NOT_FOUND', 'UNREACHABLE']),
        unknownSince: Timestamp.nullable(),
        lastCheckedAt: Timestamp.nullable(),
        checks: z.number().int().min(0),
        checkRevision: z.number().int().positive(),
        fenced: z.boolean(),
        cancelRequestedAt: Timestamp.nullable(),
      })
      .strict()
      .optional(),
    /**
     * ADR-0158: a `tracker_conflict` item's conflict, read from local records only: the task it
     * stops syncing, the linked issue (number, URL, repository), why it was recorded and the
     * conflict's version (the resolution form sends it as If-Match and rechecks the issue).
     */
    tracker: z
      .object({
        conflictId: Uuid,
        conflictVersion: Version,
        linkId: Uuid,
        taskId: Uuid,
        issueNumber: z.number().int().positive(),
        issueUrl: z.string(),
        repository: z.string(),
        reason: z.enum([
          'both_changed',
          'closed_in_review',
          'closed_not_cancellable',
          'task_closed',
        ]),
      })
      .strict()
      .optional(),
    /**
     * ADR-0172: on a `task_review` item for its named reviewer, the review questions of that very
     * review that need them, grouped on the one review row. `answers`: answered questions the
     * reviewer asked and has not marked seen ("Answer ready"; the answer text stays on the task
     * page). `needsAnotherTeammate`: open questions whose teammate can no longer answer them.
     * Derived on every read from the questions, the task's current review and the caller's
     * current authority; absent when both are empty.
     */
    reviewQuestions: z
      .object({
        answers: z.array(
          z
            .object({
              questionId: Uuid,
              assigneeUserId: Uuid,
              cited: z.enum(['run', 'evidence']),
              answeredAt: Timestamp,
            })
            .strict(),
        ),
        needsAnotherTeammate: z.array(
          z
            .object({
              questionId: Uuid,
              assigneeUserId: Uuid,
              /** ADR-0178: `returned`: the teammate returned it as the wrong person to ask. */
              reason: z.enum([
                'not_a_member',
                'suspended',
                'invited',
                'role_cannot_answer',
                'returned',
              ]),
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
    /**
     * ADR-0174: an `authorization_expired` item's authorization: the intent (renewal names it as
     * `replacesIntentId`), its employee, when it expired, who authorized it, and the open work it
     * still waits for (the oldest open dependency, and how many there are).
     */
    authorization: z
      .object({
        intentId: Uuid,
        agentId: Uuid,
        agentName: z.string(),
        expiredAt: Timestamp,
        authorizedBy: Uuid,
        blocker: z.object({ taskId: Uuid, title: z.string(), state: z.string() }).strict(),
        openBlockers: z.number().int().min(1),
      })
      .strict()
      .optional(),
    /**
     * ADR-0181: a `knowledge_correction` item's correction and how many accepted tasks still wait
     * for a review of it (in the filtered project, when the queue is filtered by one). `currentId`
     * is the lineage head the decisions bind to (null for an invalidated version); `since` is when
     * the current correction came about (the head written or invalidated, or the invalidation).
     */
    knowledgeCorrection: z
      .object({
        correction: z.enum(['superseded', 'invalidated']),
        currentId: Uuid.nullable(),
        currentInvalidated: z.boolean(),
        correctedAt: Timestamp,
        outstanding: z.number().int().min(1),
      })
      .strict()
      .optional(),
  })
  .strict()
  .meta({ id: 'WorkQueueItem' });
export const WorkQueuePage = pageOf(WorkQueueItem).meta({ id: 'WorkQueuePage' });
export const WorkQueueQuery = z
  .object({
    company: Uuid.optional(),
    project: Uuid.optional(),
    kind: WorkQueueKind.optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .strict()
  .meta({ id: 'WorkQueueQuery' });

// ------------------------------------------------------------------ monthly spend (ADR-0051)
/** Integer micro-dollars (1 USD = 1,000,000). */
const Micros = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** A UTC calendar month. */
export const UsageMonthParam = z
  .string()
  .regex(/^[0-9]{4}-(0[1-9]|1[0-2])$/, 'Use a month as YYYY-MM.');
export const UsageQuery = z
  .object({ month: UsageMonthParam.optional() })
  .strict()
  .meta({ id: 'UsageQuery' });
export const ProjectMonthUsage = z
  .object({
    companyId: Uuid,
    companyName: z.string(),
    projectId: Uuid,
    projectName: z.string(),
    /** Runs created in the month. */
    runs: z.number().int().min(0),
    /** Execution spend: recorded cost of those runs (a measured zero counts as recorded). */
    costMicros: Micros,
    /** Runs whose usage carries no cost figure at all; not counted as zero spend. */
    runsWithoutCost: z.number().int().min(0),
    /** Planning runs (plan drafts handed to the worker) created in the month (ADR-0062). */
    planningRuns: z.number().int().min(0),
    /** Recorded cost of those whose usage was measured (a measured zero counts). */
    planningCostMicros: Micros,
    /** Planning runs whose usage is unknown (still generating, timed out, from before 0048). */
    planningRunsWithoutCost: z.number().int().min(0),
    /** Execution plus planning; what the advisory target is compared with. */
    totalCostMicros: Micros,
    /** Advisory monthly target; null when none is set. Nothing blocks runs. */
    monthlyTargetMicros: Micros.nullable(),
    /** Version of the stored target, 0 when none was ever stored (If-Match "0" creates it). */
    targetVersion: z.number().int().min(0),
    /**
     * Hard limit binding this month (ADR-0069); null when none binds it. Unlike the figures
     * above (runs by creation month), the ledger charges each call to the UTC month it was
     * authorized in.
     */
    hardLimitMicros: Micros.nullable(),
    /** Version of the stored hard limit, 0 when none was ever stored. */
    hardLimitVersion: z.number().int().min(0),
    /** A stored hard limit that binds only from a later month (a deferred activation). */
    pendingHardLimit: z
      .object({ limitMicros: Micros, effectiveMonth: UsageMonthParam })
      .strict()
      .nullable(),
    /** Ledger: settled charges of calls authorized in the month. */
    ledgerSettledMicros: Micros,
    /** Ledger: outstanding holds (in flight or ambiguous) of calls authorized in the month. */
    ledgerHeldMicros: Micros,
  })
  .strict();
export const MonthlyUsage = z
  .object({
    month: UsageMonthParam,
    /** Inclusive start and exclusive end of the UTC calendar month. */
    periodStart: Timestamp,
    periodEnd: Timestamp,
    /** True while the month is still running (figures are month-to-date). */
    inProgress: z.boolean(),
    items: z.array(ProjectMonthUsage),
    totals: z
      .object({
        runs: z.number().int().min(0),
        costMicros: Micros,
        runsWithoutCost: z.number().int().min(0),
        planningRuns: z.number().int().min(0),
        planningCostMicros: Micros,
        planningRunsWithoutCost: z.number().int().min(0),
        totalCostMicros: Micros,
      })
      .strict(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'MonthlyUsage' });
export const SpendTargetUpdate = z
  .object({ monthlyTargetMicros: Micros.nullable() })
  .strict()
  .meta({ id: 'SpendTargetUpdate' });
export const ProjectSpendTarget = z
  .object({
    projectId: Uuid,
    companyId: Uuid,
    monthlyTargetMicros: Micros.nullable(),
    version: z.number().int().min(1),
    updatedBy: Uuid,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ProjectSpendTarget' });

// ------------------------------------------------------------------ hard spend limits (ADR-0069)
export const SpendLimitUpdate = z
  .object({ limitMicros: Micros.nullable() })
  .strict()
  .meta({ id: 'SpendLimitUpdate' });
export const SpendHold = z
  .object({
    reservationId: Uuid,
    state: z.enum(['held', 'ambiguous']),
    reservedMicros: Micros,
    route: z.string(),
    createdAt: Timestamp,
    /** Why an ambiguous hold is kept in full (the call may have been sent and billed). */
    note: z.string().nullable(),
    /**
     * The provider's id of the answer to this call, when one arrived (ADR-0083). Without it no
     * provider usage record can be matched to the call, and an ambiguous hold stays in full.
     */
    providerResponseId: z.string().nullable(),
    /** The work behind the hold: a task run or a plan draft's planning run. */
    source: z.discriminatedUnion('kind', [
      z
        .object({ kind: z.literal('task_run'), runId: Uuid, taskId: Uuid, taskTitle: z.string() })
        .strict(),
      z
        .object({
          kind: z.literal('planning_run'),
          draftId: Uuid,
          objectiveId: Uuid,
          objectiveTitle: z.string(),
        })
        .strict(),
    ]),
  })
  .strict();
/**
 * Work that can still send a model request outside the spend ledger (ADR-0081): a run or
 * planning run handed to the base task queue, where a worker from before the ledger may execute
 * it, or a paid private-pool job already dispatched (a pool may run a job more than once).
 */
export const SpendUnfencedWork = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('task_run'),
      runId: Uuid,
      taskId: Uuid,
      taskTitle: z.string(),
      state: z.enum(['queued', 'running']),
      createdAt: Timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('planning_run'),
      draftId: Uuid,
      objectiveId: Uuid,
      objectiveTitle: z.string(),
      createdAt: Timestamp,
    })
    .strict(),
  z
    .object({
      kind: z.literal('pool_job'),
      jobId: Uuid,
      runId: Uuid,
      taskId: Uuid,
      taskTitle: z.string(),
      status: z.enum(['queued', 'leased', 'expired', 'cancelled']),
      createdAt: Timestamp,
    })
    .strict(),
]);
export const ProjectSpendLimit = z
  .object({
    projectId: Uuid,
    companyId: Uuid,
    /** Stored hard limit; null when none is set. */
    limitMicros: Micros.nullable(),
    /** First UTC month the limit binds; null when none is set. */
    effectiveMonth: UsageMonthParam.nullable(),
    /**
     * True when the limit binds the current UTC month and no work can still send a request
     * outside the ledger (`unfencedWork` empty, ADR-0081).
     */
    activeThisMonth: z.boolean(),
    /**
     * True when the month is at or past `effectiveMonth`: every paid call of ledger-route work
     * is reserved against the limit, even while `activeThisMonth` waits for older work to drain.
     */
    enforcedThisMonth: z.boolean(),
    /**
     * Why the limit is not active now: this month has spend the ledger cannot account for, so a
     * new limit starts next month (`spend_history_unresolved`), or work outside the ledger can
     * still send requests and activation waits until it finishes or is cancelled
     * (`spend_work_unfenced`).
     */
    deferral: z
      .object({
        code: z.enum(['spend_history_unresolved', 'spend_work_unfenced']),
        message: z.string(),
      })
      .strict()
      .nullable(),
    /** Work that can still send outside the ledger, oldest first (at most 50; listed while a limit is stored). */
    unfencedWork: z.array(SpendUnfencedWork),
    /** How many such items there are in all (the list may be shorter). */
    unfencedWorkTotal: z.number().int().min(0),
    /**
     * The workers that execute ledger-route work (ADR-0081): `offline` when none polled their
     * queue in the last 2 minutes (new work then waits in the queue; it is never handed to an
     * older worker), `unknown` when the execution service could not be asked. `waiting*` count
     * this project's ledger-route task runs still queued and planning runs still generating.
     */
    ledgerWorkers: z
      .object({
        state: z.enum(['online', 'offline', 'unknown']),
        waitingTaskRuns: z.number().int().min(0),
        waitingPlanningRuns: z.number().int().min(0),
      })
      .strict(),
    /** 0 when none was ever stored (If-Match "0" creates it). */
    version: z.number().int().min(0),
    /** The current UTC month the figures below cover (month of call authorization). */
    month: UsageMonthParam,
    settledMicros: Micros,
    heldMicros: Micros,
    /** limit − settled − held, never below zero; null while the limit is not enforced this month. */
    availableMicros: Micros.nullable(),
    /** Outstanding holds of the month, newest first (at most 100). */
    holds: z.array(SpendHold),
    updatedAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'ProjectSpendLimit' });

// ------------------------------------------------------------------ reconciliation (ADR-0083)
/** Why an ambiguous hold cannot be settled from provider evidence; it then stays in full. */
export const SPEND_RECONCILIATION_UNMATCHED = [
  /** The hold is in flight (held), settled or released: only an ambiguous hold reconciles. */
  'not_ambiguous',
  /** The call's route has no adapter whose usage records can be read back. */
  'unsupported_route',
  /** No answer arrived (e.g. a timeout before any response), so no provider id was captured. */
  'no_provider_response',
  /** The model endpoint was removed or changed since the call was authorized. */
  'endpoint_changed',
  /** The endpoint's credential cannot be used or the endpoint may not be reached from here. */
  'endpoint_unavailable',
  /** The provider could not be asked (unreachable, error answer). */
  'provider_unavailable',
  /** The provider holds no record for the captured response id (it did not retain it). */
  'provider_record_not_found',
  /** The provider's record is not usable evidence (no per-answer usage, other id). */
  'provider_record_unusable',
  /** The record is for another model than the call's route. */
  'model_mismatch',
] as const;
export const SpendReconciliationPreview = z
  .object({
    reservationId: Uuid,
    projectId: Uuid,
    /** The UTC month the call was authorized in; the settlement counts there. */
    month: UsageMonthParam,
    state: z.enum(['held', 'settled', 'released', 'ambiguous']),
    route: z.string(),
    reservedMicros: Micros,
    providerResponseId: z.string().nullable(),
    /** True when the provider's record matches this attempt and can settle it now. */
    matched: z.boolean(),
    unmatched: z
      .object({ code: z.enum(SPEND_RECONCILIATION_UNMATCHED), message: z.string() })
      .strict()
      .nullable(),
    /** The endpoint the call was authorized on (frozen version) and the record was read from. */
    endpoint: z
      .object({ alias: z.string(), baseUrl: z.string(), version: z.number().int() })
      .strict()
      .nullable(),
    /** The tariff and bounds frozen when the call was authorized. */
    tariff: z
      .object({
        promptPer1kMicros: Micros,
        completionPer1kMicros: Micros,
        promptTokenBound: z.number().int().min(0).nullable(),
        outputTokenBound: z.number().int().min(0).nullable(),
      })
      .strict(),
    /** The provider's own usage record of the answer. */
    usage: z
      .object({
        providerResponseId: z.string(),
        providerModel: z.string(),
        createdAt: Timestamp.nullable(),
        promptTokens: z.number().int().min(0),
        completionTokens: z.number().int().min(0),
      })
      .strict()
      .nullable(),
    /** The settlement at the frozen tariff: what is charged and what goes back to available. */
    settlement: z
      .object({
        settledMicros: Micros,
        /** reserved − settled; negative when usage exceeded the authorized bound. */
        availableChangeMicros: z.number().int(),
        exceededBound: z.boolean(),
      })
      .strict()
      .nullable(),
    /** Available spend of that month before and after, when a limit is enforced in it. */
    available: z
      .object({ limitMicros: Micros, beforeMicros: Micros, afterMicros: Micros })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'SpendReconciliationPreview' });
/**
 * Confirms the settlement of an ambiguous hold from the provider record previewed for it. The
 * usage is read from the provider again; it is never taken from the request.
 */
export const SpendReconciliationRequest = z
  .object({ providerResponseId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/) })
  .strict()
  .meta({ id: 'SpendReconciliationRequest' });
export const SpendReconciliation = z
  .object({
    reconciliationId: Uuid,
    reservationId: Uuid,
    projectId: Uuid,
    /** `settled` now, or `already_reconciled` (a replay: nothing changed). */
    outcome: z.enum(['settled', 'already_reconciled']),
    month: UsageMonthParam,
    route: z.string(),
    endpointVersion: z.number().int().nullable(),
    providerResponseId: z.string(),
    providerModel: z.string(),
    promptTokens: z.number().int().min(0),
    completionTokens: z.number().int().min(0),
    reservedMicros: Micros,
    settledMicros: Micros,
    exceededBound: z.boolean(),
    reconciledBy: Uuid,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'SpendReconciliation' });

// ------------------------------------------------------------------ outstanding holds (ADR-0090)
export const OutstandingHoldsQuery = z
  .object({
    /** Only holds of calls authorized in this UTC month; every month when omitted. */
    month: UsageMonthParam.optional(),
    state: z.enum(['held', 'ambiguous']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict()
  .meta({ id: 'OutstandingHoldsQuery' });
export const OutstandingHold = SpendHold.extend({
  /** The UTC month the call was authorized in; a settlement counts there. */
  month: UsageMonthParam,
  /**
   * Whether a provider receipt can be looked up for this hold: `available` (ambiguous, with the
   * provider's response id, on a route whose records can be read back), `call_in_progress` (held:
   * the worker settles or releases it), `no_provider_response` or `unsupported_route`.
   */
  receipt: z.enum(['available', 'call_in_progress', 'no_provider_response', 'unsupported_route']),
})
  .strict()
  .meta({ id: 'OutstandingHold' });
export const OutstandingHoldPage = z
  .object({
    /** Oldest first, by when the call was authorized (then id). */
    items: z.array(OutstandingHold),
    nextCursor: z.string().nullable(),
    /** The ledger's current UTC month. */
    currentMonth: UsageMonthParam,
    /** Each month on this page and the current month, each with its own balance. */
    balances: z.array(
      z
        .object({
          month: UsageMonthParam,
          settledMicros: Micros,
          heldMicros: Micros,
          current: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'OutstandingHoldPage' });

/**
 * Whether a worker that executes ledger-route work is polling (ADR-0081, ADR-0083), for forms
 * that queue work: `offline` (work can still be queued; it waits), `unknown` (the execution
 * service could not be asked).
 */
export const LedgerWorkerAvailability = z
  .object({
    state: z.enum(['online', 'offline', 'unknown']),
    /** Plain words for `offline` and `unknown`; null while online. */
    message: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'LedgerWorkerAvailability' });

// ------------------------------------------------------------------ cost per accepted task (OPS-002)
export const DeliveryCostQuery = z
  .object({
    month: UsageMonthParam.optional(),
    /** Drill down: list this project's accepted tasks with their attempts. */
    projectId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'DeliveryCostQuery' });
const DeliveryFigures = {
  /** Tasks accepted in the month. */
  accepted: z.number().int().min(0),
  /** Accepted tasks with at least one run, every run accounted for (ADR-0090). */
  fullyPriced: z.number().int().min(0),
  /** Accepted tasks with no run at all (done by people). */
  withoutRuns: z.number().int().min(0),
  /**
   * Known charge of every run of those tasks created up to acceptance: for a run in the spend
   * ledger, the settlements of its physical calls (failed and fallback calls included, late
   * reconciliations included); for a run from before the ledger, its recorded cost (ADR-0090).
   */
  knownCostMicros: Micros,
  /**
   * Runs of those tasks not accounted for, never counted as zero: no cost figure, a paid call
   * still held or possibly billed, or partly recorded outside the ledger.
   */
  runsWithoutCost: z.number().int().min(0),
  /** What unresolved paid calls of those runs still hold (their upper bound, not a charge). */
  unresolvedExposureMicros: Micros,
  /** Known cost of the fully priced tasks divided by `fullyPriced`; null when none. */
  averageCostMicros: Micros.nullable(),
};
export const ProjectDeliveryCost = z
  .object({
    companyId: Uuid,
    companyName: z.string(),
    projectId: Uuid,
    projectName: z.string(),
    ...DeliveryFigures,
  })
  .strict()
  .meta({ id: 'ProjectDeliveryCost' });
/**
 * One run behind an accepted task and where its charge comes from (ADR-0090): `ledger` (every
 * physical call reserved and settled in the spend ledger), `run_summary` (a run from before the
 * ledger: its recorded cost) or `partial` (some calls in the ledger, the run outside it: neither
 * source is complete, and they are never added together).
 */
export const DeliveryAttempt = z
  .object({
    id: Uuid,
    state: z.string(),
    createdAt: Timestamp,
    costSource: z.enum(['ledger', 'run_summary', 'partial']),
    /**
     * Known charge: settled calls (ledger), the recorded cost (run summary; null without a
     * figure), or the larger of the two incomplete figures (partial).
     */
    costMicros: Micros.nullable(),
    /** Every call settled or released and the run finished; or a priced run summary. */
    accounted: z.boolean(),
    /** Paid calls still held or possibly billed (ambiguous). */
    unresolvedCalls: z.number().int().min(0),
    /** What those calls hold. */
    exposureMicros: Micros,
    /** An unresolved paid call had no upper bound: the exposure is not fully known. */
    exposureUnbounded: z.boolean(),
    /** The UTC months the run's ledger calls count in (their authorization months). */
    ledgerMonths: z.array(UsageMonthParam),
    /** Late settlements from provider receipts, each in its call's original month. */
    corrections: z.array(
      z
        .object({
          reservationId: Uuid,
          month: UsageMonthParam,
          reservedMicros: Micros,
          settledMicros: Micros,
          reconciledAt: Timestamp,
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'DeliveryAttempt' });
export const DeliveredTask = z
  .object({
    taskId: Uuid,
    title: z.string(),
    acceptedAt: Timestamp,
    fullyPriced: z.boolean(),
    knownCostMicros: Micros,
    runsWithoutCost: z.number().int().min(0),
    unresolvedExposureMicros: Micros,
    /** Every run created up to acceptance, oldest first. */
    attempts: z.array(DeliveryAttempt),
  })
  .strict()
  .meta({ id: 'DeliveredTask' });
export const DeliveryCost = z
  .object({
    month: UsageMonthParam,
    periodStart: Timestamp,
    periodEnd: Timestamp,
    inProgress: z.boolean(),
    /** Projects with at least one task accepted in the month. */
    items: z.array(ProjectDeliveryCost),
    totals: z.object(DeliveryFigures).strict(),
    /** With `projectId`: that project's accepted tasks (up to 200, newest first). */
    drillDown: z
      .object({ projectId: Uuid, tasks: z.array(DeliveredTask), truncated: z.boolean() })
      .strict()
      .nullable(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DeliveryCost' });
