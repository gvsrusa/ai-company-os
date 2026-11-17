import { z } from 'zod';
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
      })
      .strict(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'OperationsSummary' });

export const ReconciliationResult = z
  .object({
    pullRequests: z
      .object({
        checked: z.number().int(),
        refreshed: z.number().int(),
        failed: z.array(z.object({ id: Uuid, error: z.string() }).strict()),
      })
      .strict(),
    repositories: z
      .object({
        checked: z.number().int(),
        verified: z.number().int(),
        unreachable: z.number().int(),
        failed: z.array(z.object({ id: Uuid, error: z.string() }).strict()),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'ReconciliationResult' });
