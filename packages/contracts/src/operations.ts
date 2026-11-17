import { z } from 'zod';
import { ReliabilitySummary } from './signals.js';
import { pageOf, Timestamp, Uuid } from './common.js';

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
