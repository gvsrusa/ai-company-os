import { z } from 'zod';
import { DisplayName, Timestamp, Uuid, Version } from './common.js';
import { Repository } from './catalog.js';
import { AgentRun, Task } from './runtime.js';

/** `env:NAME` secret reference; the value never enters the database or API responses (SEC-003). */
export const SecretRef = z
  .string()
  .regex(/^env:[A-Z][A-Z0-9_]{2,63}$/, 'must be a secret reference like env:GITHUB_TOKEN');

export const ConnectionCreate = z
  .object({
    displayName: DisplayName,
    credentialRef: SecretRef,
    webhookSecretRef: SecretRef.nullable().default(null),
  })
  .strict()
  .meta({ id: 'ConnectionCreate' });
export const Connection = z
  .object({
    id: Uuid,
    companyId: Uuid,
    provider: z.literal('github'),
    displayName: z.string(),
    credentialRef: z.string(),
    webhookSecretRef: z.string().nullable(),
    status: z.enum(['pending', 'active', 'failed', 'revoked']),
    accountLogin: z.string().nullable(),
    capabilities: z.array(z.string()),
    lastVerifiedAt: Timestamp.nullable(),
    lastError: z.string().nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Connection' });
export const ConnectionList = z
  .object({ items: z.array(Connection) })
  .strict()
  .meta({ id: 'ConnectionList' });
export const RepositoryVerify = z
  .object({ connectionId: Uuid })
  .strict()
  .meta({ id: 'RepositoryVerify' });

export const CheckRun = z
  .object({
    name: z.string(),
    status: z.string(),
    conclusion: z.string().nullable(),
    url: z.string().nullable(),
  })
  .strict();
export const PullRequest = z
  .object({
    id: Uuid,
    repositoryId: Uuid,
    taskId: Uuid,
    runId: Uuid,
    number: z.number().int(),
    url: z.string(),
    headBranch: z.string(),
    headSha: z.string(),
    baseBranch: z.string(),
    baseSha: z.string(),
    state: z.enum(['open', 'closed', 'merged']),
    checksStatus: z.enum(['unknown', 'pending', 'success', 'failure', 'neutral']),
    checks: z.array(CheckRun),
    /** When GitHub was last read. Older observations are shown as such, never as current. */
    observedAt: Timestamp,
    needsRefresh: z.boolean(),
  })
  .strict()
  .meta({ id: 'PullRequest' });

export const EvidenceItem = z
  .object({
    id: Uuid,
    subjectType: z.string(),
    subjectId: Uuid,
    evidenceType: z.string(),
    origin: z.string(),
    artifactUri: z.string().nullable(),
    contentSha256: z.string().nullable(),
    summary: z.record(z.string(), z.unknown()),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'EvidenceItem' });

export const DesignBriefCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    problem: z.string().trim().min(1).max(5000),
    audience: z.string().trim().min(1).max(2000),
    journeys: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
    acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).min(1).max(20),
  })
  .strict()
  .meta({ id: 'DesignBriefCreate' });
export const DesignBrief = z
  .object({
    id: Uuid,
    projectId: Uuid,
    title: z.string(),
    problem: z.string(),
    audience: z.string(),
    journeys: z.array(z.string()),
    acceptanceCriteria: z.array(z.string()),
    status: z.enum(['exploring', 'approved']),
    approvedConceptId: Uuid.nullable(),
    version: Version,
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignBrief' });
export const DesignBriefList = z
  .object({ items: z.array(DesignBrief) })
  .strict()
  .meta({ id: 'DesignBriefList' });

export const DesignConceptSubmit = z
  .object({
    title: z.string().trim().min(1).max(200),
    rationale: z.string().trim().min(1).max(5000),
    html: z.string().min(20).max(200_000),
  })
  .strict()
  .meta({ id: 'DesignConceptSubmit' });
export const A11yViolation = z
  .object({
    id: z.string(),
    impact: z.string().nullable(),
    help: z.string(),
    nodes: z.number().int(),
  })
  .strict();
export const DesignRender = z
  .object({
    viewport: z.enum(['desktop', 'narrow']),
    width: z.number().int(),
    height: z.number().int(),
    screenshotArtifactId: Uuid,
    a11yCritical: z.number().int(),
    a11ySerious: z.number().int(),
    a11yViolations: z.array(A11yViolation),
    renderer: z.string(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignRender' });
export const DesignConcept = z
  .object({
    id: Uuid,
    briefId: Uuid,
    title: z.string(),
    rationale: z.string(),
    prototypeArtifactId: Uuid,
    authorType: z.enum(['human', 'agent']),
    authorId: Uuid,
    runId: Uuid.nullable(),
    renderStatus: z.enum(['pending', 'rendered', 'failed']),
    renders: z.array(DesignRender),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignConcept' });
export const DesignReviewCreate = z
  .object({
    conceptId: Uuid,
    decision: z.enum(['approved', 'changes_requested']),
    notes: z.string().trim().min(1).max(5000),
  })
  .strict()
  .meta({ id: 'DesignReviewCreate' });
export const DesignReview = z
  .object({
    id: Uuid,
    conceptId: Uuid,
    reviewerId: Uuid,
    decision: z.enum(['approved', 'changes_requested']),
    notes: z.string(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'DesignReview' });
export const DesignBriefDetail = z
  .object({ brief: DesignBrief, concepts: z.array(DesignConcept), reviews: z.array(DesignReview) })
  .strict()
  .meta({ id: 'DesignBriefDetail' });

/** Everything that backs a task's outcome, from authoritative sources (WORK-004, LIF-003, DES-008). */
export const TaskEvidence = z
  .object({
    task: Task,
    repository: Repository.nullable(),
    designBrief: DesignBrief.nullable(),
    approvedConcept: DesignConcept.nullable(),
    runs: z.array(AgentRun),
    pullRequests: z.array(PullRequest),
    evidence: z.array(EvidenceItem),
  })
  .strict()
  .meta({ id: 'TaskEvidence' });
