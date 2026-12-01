import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

const Sha = z.string().regex(/^[0-9a-f]{40}$/);

/**
 * ADR-0197: `POST /v1/agent-runs/{runId}/reviews`. Ask another AI employee for an independent,
 * read-only review of a finished run's published change. The reviewer reads only the evidence
 * pinned when the review is requested and can report findings; it cannot write, test, publish or
 * request approvals.
 */
export const RunReviewCreate = z.object({ agentId: Uuid }).strict().meta({ id: 'RunReviewCreate' });

export const RunReviewFinding = z
  .object({
    severity: z.enum(['high', 'medium', 'low']),
    path: z.string().nullable(),
    line: z.number().int().positive().nullable(),
    criterion: z.string().nullable(),
    message: z.string(),
  })
  .strict()
  .meta({ id: 'RunReviewFinding' });

/**
 * One review. `current` is false once the pull request's head has moved past the reviewed
 * commit: its findings no longer describe the change and cannot support acceptance.
 */
export const RunReview = z
  .object({
    runId: Uuid,
    agentId: Uuid,
    agentName: z.string(),
    state: z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']),
    outcome: z.string().nullable(),
    baseSha: Sha,
    headSha: Sha,
    bundleDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    requestedAt: Timestamp,
    current: z.boolean(),
    findings: z.array(RunReviewFinding).max(50),
  })
  .strict()
  .meta({ id: 'RunReview' });

/** ADR-0197: `GET /v1/agent-runs/{runId}/reviews`, newest first (up to 20). */
export const RunReviewList = z
  .object({
    reviewedRunId: Uuid,
    currentHeadSha: Sha.nullable(),
    items: z.array(RunReview).max(20),
  })
  .strict()
  .meta({ id: 'RunReviewList' });
