import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0201: the terms a sponsor approves before an implementing run starts. The reviewer's share
 * is reserved out of the budget; the implementer may spend the rest.
 */
export const RunMandateTerms = z
  .object({
    agentId: Uuid,
    reviewerAgentId: Uuid,
    permittedOperations: z.array(z.enum(['implement', 'request_review'])).min(1),
    budgetMicros: z.number().int().positive(),
    reviewShareMicros: z.number().int().min(0),
    expiresAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunMandateTerms' });

/** ADR-0201: `POST /v1/tasks/{taskId}/mandates/preview`: the normalized terms and their wording. */
export const RunMandatePreview = z
  .object({
    taskId: Uuid,
    terms: RunMandateTerms.extend({ implementerBudgetMicros: z.number().int().min(0) }).strict(),
    summary: z
      .object({
        companyId: Uuid,
        agentName: z.string(),
        reviewerName: z.string(),
        lines: z.array(z.string()),
      })
      .strict(),
  })
  .strict()
  .meta({ id: 'RunMandatePreview' });

export const RunHandoff = z
  .object({
    id: Uuid,
    parentRunId: Uuid,
    requestId: Uuid,
    state: z.enum(['requested', 'started', 'refused']),
    childRunId: Uuid.nullable(),
    refusedReason: z.string().nullable(),
    createdAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RunHandoff' });

/** ADR-0201: a mandate with its runs and handoffs. `status` derives expiry from `expiresAt`. */
export const RunMandate = z
  .object({
    id: Uuid,
    taskId: Uuid,
    companyId: Uuid,
    sponsorId: Uuid,
    agentId: Uuid,
    reviewerAgentId: Uuid,
    permittedOperations: z.array(z.enum(['implement', 'request_review'])),
    budgetMicros: z.number().int(),
    reviewShareMicros: z.number().int(),
    status: z.enum(['active', 'revoked', 'expired']),
    revokedReason: z.string().nullable(),
    revokedAt: Timestamp.nullable(),
    expiresAt: Timestamp,
    createdAt: Timestamp,
    version: z.number().int().positive(),
    runs: z.array(
      z
        .object({ runId: Uuid, state: z.string(), role: z.enum(['implementer', 'reviewer']) })
        .strict(),
    ),
    handoffs: z.array(RunHandoff),
  })
  .strict()
  .meta({ id: 'RunMandate' });

export const RunMandateRevoke = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'RunMandateRevoke' });
