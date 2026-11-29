import { z } from 'zod';
import { APPROVAL_STATUSES, APPROVER_ROLES } from '@aicos/domain';
import { Timestamp, Uuid } from './common.js';
import { Environment } from './catalog.js';
import { RequiredChecksBinding } from './required-checks.js';
import { MergeModeBinding } from './merge-mode.js';

/** Open action name (`noun.verb`); the API accepts only actions registered with an executor. */
export const ApprovalActionName = z
  .string()
  .regex(
    /^[a-z][a-z_]{0,30}\.[a-z][a-z_]{0,30}$/,
    'must look like noun.verb, e.g. pull_request.merge',
  )
  .meta({ example: 'pull_request.merge' });
export const ApprovalStatus = z.enum(APPROVAL_STATUSES);
export const ApproverRole = z.enum(APPROVER_ROLES);
const Sha = z.string().regex(/^[0-9a-f]{40}$/, 'must be a 40-character commit SHA');
const Reason = z.string().trim().min(1).max(2000);

// ------------------------------------------------------------------ targets per action
/** What a person asks for: a tracked pull request, optionally pinned to the head they reviewed. */
export const PullRequestMergeRequest = z
  .object({ pullRequestId: Uuid, headSha: Sha.optional() })
  .strict()
  .meta({ id: 'PullRequestMergeRequest' });
/** The exact, stored target of `pull_request.merge`; its digest binds the approval. */
export const PullRequestMergeTarget = z
  .object({
    pullRequestId: Uuid,
    repositoryId: Uuid,
    owner: z.string().min(1).max(100),
    repo: z.string().min(1).max(100),
    number: z.number().int().positive(),
    headSha: Sha,
    baseBranch: z.string().min(1).max(200),
    /**
     * Present when the repository requires contract evidence for merge (ADR-0063): the impact
     * check the approval is bound to and the digest of what it saw (head, interfaces, baseline
     * digests and registered consumers). Decisions and execution re-check it.
     */
    contractEvidence: z
      .object({
        checkId: Uuid,
        evidenceDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      })
      .strict()
      .optional(),
    /**
     * Present when the repository requires named CI checks (ADR-0079): the policy version and
     * digest, and the run that satisfied each check at the head. Decisions and execution
     * (with a fresh provider read) re-check it.
     */
    requiredChecks: RequiredChecksBinding.optional(),
    /**
     * Present when the repository has a stored merge mode (ADR-0082): the mode and its version.
     * Absent: direct, version 0. Any change of the repository's mode invalidates the request.
     */
    mergeMode: MergeModeBinding.optional(),
  })
  .strict()
  .meta({ id: 'PullRequestMergeTarget' });

/** What a person asks for: promoting a requested deployment (OPS-003). */
export const DeploymentPromoteRequest = z
  .object({ deploymentId: Uuid })
  .strict()
  .meta({ id: 'DeploymentPromoteRequest' });
/**
 * The release a promotion replaces (ADR-0084): the deployment live in the target's application
 * and environment when the approval was requested. Null is an explicit first launch.
 */
export const DeploymentPromoteReplaces = z
  .object({
    deploymentId: Uuid,
    revision: Sha,
    /** The replaced release's artifact digest and build (ADR-0087; absent on older approvals). */
    artifactDigest: z
      .string()
      .regex(/^sha256:[0-9a-f]{64}$/)
      .optional(),
    buildId: Uuid.optional(),
  })
  .strict()
  .meta({ id: 'DeploymentPromoteReplaces' });
/**
 * The exact, stored target of `deployment.promote`: the application, environment, revision and
 * artifact digest, and the live deployment it replaces (`replaces`, ADR-0084). Any change to
 * the deployment after approval, or another release going live there first, invalidates the
 * approval. `replaces` is absent only on approvals requested before that binding; a production
 * one of those needs a fresh review.
 */
export const DeploymentPromoteTarget = z
  .object({
    deploymentId: Uuid,
    applicationId: Uuid,
    environment: Environment,
    revision: Sha,
    artifactDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    /**
     * ADR-0087: the exact recorded artifact, its build and repository. Execution (and the
     * database) refuse when the deployment was re-pointed at another record, even one of identical
     * revision and digest. Absent on approvals requested before that binding.
     */
    artifactId: Uuid.optional(),
    buildId: Uuid.optional(),
    repositoryId: Uuid.optional(),
    replaces: DeploymentPromoteReplaces.nullable().optional(),
    /**
     * ADR-0085: the verified staging deployment a production deployment promotes and its
     * deciding check when the approval was requested. Execution refuses if either changed.
     */
    stagingEvidence: z.object({ deploymentId: Uuid, checkId: Uuid }).strict().optional(),
  })
  .strict()
  .meta({ id: 'DeploymentPromoteTarget' });
/**
 * What a promotion of a requested deployment would replace now (ADR-0084): the live deployment
 * of its application and environment (null: nothing has gone live there). An approval page
 * compares it with the target's `replaces`.
 */
export const DeploymentLiveRelease = z
  .object({
    deploymentId: Uuid,
    applicationId: Uuid,
    environment: Environment,
    live: z
      .object({ deploymentId: Uuid, revision: Sha, finishedAt: Timestamp.nullable() })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'DeploymentLiveRelease' });

/** What a proposer asks for: approval of their reuse proposal (CAP-014). */
export const ArchitectureReuseRequest = z
  .object({ reuseProposalId: Uuid })
  .strict()
  .meta({ id: 'ArchitectureReuseRequest' });
/** The exact, stored target of `architecture.reuse`: what was proposed, bound by digest. */
export const ArchitectureReuseTarget = z
  .object({
    reuseProposalId: Uuid,
    proposedOwnerProjectId: Uuid,
    requestIds: z.array(Uuid).min(2),
    rationaleSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .strict()
  .meta({ id: 'ArchitectureReuseTarget' });
/** What a person asks for: retiring a deprecated version before every consumer migrated (CAP-015). */
export const RetireExceptionRequest = z
  .object({ interfaceVersionId: Uuid })
  .strict()
  .meta({ id: 'RetireExceptionRequest' });
/** The exact target of `contract.retire_exception`: the version and the consumers left behind. */
export const RetireExceptionTarget = z
  .object({
    interfaceVersionId: Uuid,
    unmigratedConsumerApplicationIds: z.array(Uuid).min(1),
  })
  .strict()
  .meta({ id: 'RetireExceptionTarget' });

// ------------------------------------------------------------------ policies (ORG-005)
export const ApprovalPolicy = z
  .object({
    action: z.string(),
    requiredApprovals: z.number().int(),
    approverRole: ApproverRole,
    expiresAfterHours: z.number().int(),
    /** 0 while the company uses the default; the first stored policy is version 1. */
    version: z.number().int().nonnegative(),
    isDefault: z.boolean(),
    updatedAt: Timestamp.nullable(),
    /** deployment.promote only: environments whose promotion needs approval (always production). */
    gatedEnvironments: z.array(Environment).optional(),
    /** The requester may decide their own request while no one else holds the approver role (ADR-0050). */
    allowSoleApprover: z.boolean(),
  })
  .strict()
  .meta({ id: 'ApprovalPolicy' });
export const ApprovalPolicyList = z
  .object({ items: z.array(ApprovalPolicy) })
  .strict()
  .meta({ id: 'ApprovalPolicyList' });
export const ApprovalPolicyUpdate = z
  .object({
    requiredApprovals: z.number().int().min(1).max(3),
    approverRole: ApproverRole,
    expiresAfterHours: z.number().int().min(1).max(720),
    /**
     * deployment.promote only: environments whose promotion needs approval. Production is always
     * gated; omitted, only production is.
     */
    gatedEnvironments: z
      .array(Environment)
      .min(1)
      .max(3)
      .refine((v) => v.includes('production'), 'must include production')
      .refine((v) => new Set(v).size === v.length, 'must not repeat an environment')
      .optional(),
    /** Omitted: false. See ApprovalPolicy.allowSoleApprover. */
    allowSoleApprover: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'ApprovalPolicyUpdate' });

// ------------------------------------------------------------------ requests (SAD §9.2)
export const ApprovalRequestCreate = z
  .object({
    action: ApprovalActionName,
    /** Validated by the action's own target schema. */
    target: z.record(z.string(), z.unknown()),
    reason: Reason,
    evidenceIds: z.array(Uuid).max(20).default([]),
  })
  .strict()
  .meta({ id: 'ApprovalRequestCreate' });
export const ApprovalDecisionCreate = z
  .object({ decision: z.enum(['approve', 'reject']), reason: Reason })
  .strict()
  .meta({ id: 'ApprovalDecisionCreate' });
/** Withdraws an open (pending or approved) request before it executes (ADR-0075). */
export const ApprovalRevoke = z.object({ reason: Reason }).strict().meta({ id: 'ApprovalRevoke' });
export const ApprovalRequestQuery = z
  .object({
    status: ApprovalStatus.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export const ApprovalDecision = z
  .object({
    id: Uuid,
    actorId: Uuid,
    decision: z.enum(['approved', 'rejected']),
    reason: z.string(),
    /** Decided by the requester as the only possible approver (ADR-0050). */
    soleApprover: z.boolean(),
    policyVersion: z.number().int(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ApprovalDecision' });
export const ApprovalRequest = z
  .object({
    id: Uuid,
    companyId: Uuid,
    action: z.string(),
    title: z.string(),
    target: z.record(z.string(), z.unknown()),
    targetDigest: z.string(),
    requestedBy: z.object({ type: z.enum(['human', 'agent']), id: Uuid }).strict(),
    /** Set when an agent asked; the person who started that run may not decide. */
    runId: Uuid.nullable(),
    /** The asking request's X-Request-Id; for an agent's request, its run's (NFR-011). */
    correlationId: Uuid.nullable(),
    reason: z.string(),
    evidenceIds: z.array(Uuid),
    status: ApprovalStatus,
    expiresAt: Timestamp,
    /** The policy the request is decided under (the current one while it is open). */
    policy: z
      .object({
        version: z.number().int(),
        requiredApprovals: z.number().int(),
        approverRole: ApproverRole,
      })
      .strict(),
    /** Distinct approvals that count under the request's policy version. */
    approvals: z.number().int(),
    decisions: z.array(ApprovalDecision),
    execution: z
      .object({
        by: Uuid,
        at: Timestamp,
        result: z.record(z.string(), z.unknown()).nullable(),
        error: z.string().nullable(),
      })
      .strict()
      .nullable(),
    /** Whether the caller may approve or reject now (role, separation of duties, not yet decided). */
    canDecide: z.boolean(),
    /** With canDecide: the caller decides their own request as the sole approver (ADR-0050). */
    decideAsSoleApprover: z.boolean(),
    /** Whether the caller may execute now (approved, approver role or the human requester). */
    canExecute: z.boolean(),
    /**
     * Who withdrew the request while it was open, when and why (ADR-0075); null unless revoked.
     */
    revocation: z.object({ by: Uuid, at: Timestamp, reason: z.string() }).strict().nullable(),
    /** Whether the caller may revoke it now (open and not expired; owners and admins). */
    canRevoke: z.boolean(),
    version: z.number().int().positive(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ApprovalRequest' });
export const ApprovalRequestList = z
  .object({ items: z.array(ApprovalRequest) })
  .strict()
  .meta({ id: 'ApprovalRequestList' });
