import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

export const RunMandateGrader = z
  .object({
    agentId: Uuid,
    role: z.enum(['grader', 'adviser']),
    shareMicros: z.number().int().positive(),
  })
  .strict()
  .meta({ id: 'RunMandateGrader' });

/**
 * ADR-0201: the terms a sponsor approves before an implementing run starts. The reviewer's share
 * is reserved out of the budget; the implementer may spend the rest.
 */
export const RunMandateTerms = z
  .object({
    agentId: Uuid,
    reviewerAgentId: Uuid,
    permittedOperations: z
      .array(z.enum(['implement', 'request_review', 'address_findings']))
      .min(1),
    budgetMicros: z.number().int().positive(),
    reviewShareMicros: z.number().int().min(0),
    expiresAt: Timestamp,
    /** ADR-0206: up to three graders or advisers sharing the review pool. */
    graders: z.array(RunMandateGrader).max(3).optional(),
  })
  .strict()
  .meta({ id: 'RunMandateTerms' });

/** ADR-0201: `POST /v1/tasks/{taskId}/mandates/preview`: the normalized terms and their wording. */
export const RunMandatePreview = z
  .object({
    taskId: Uuid,
    terms: RunMandateTerms.extend({
      implementerBudgetMicros: z.number().int().min(0),
      graders: z.array(RunMandateGrader),
    }).strict(),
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
    role: z.enum(['reviewer', 'grader', 'adviser']),
    reservedMicros: z.number().int().nullable(),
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
    permittedOperations: z.array(z.enum(['implement', 'request_review', 'address_findings'])),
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
    graders: z.array(RunMandateGrader),
    /** ADR-0208: the follow-up started (or refused) after reviews reported findings. */
    wakes: z.array(
      z
        .object({
          parentRunId: Uuid,
          state: z.enum(['requested', 'started', 'refused']),
          followupRunId: Uuid.nullable(),
          refusedReason: z.string().nullable(),
        })
        .strict(),
    ),
    /** ADR-0205: expiry-only renewals, oldest first. */
    renewals: z.array(
      z
        .object({
          previousExpiresAt: Timestamp,
          expiresAt: Timestamp,
          renewedBy: Uuid,
          renewedAt: Timestamp,
        })
        .strict(),
    ),
    /** ADR-0210: connector grants covered by this consent; null on mandates from before it. */
    connectorTools: z.array(z.string()).nullable(),
  })
  .strict()
  .meta({ id: 'RunMandate' });

export const RunMandateRevoke = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'RunMandateRevoke' });

/**
 * ADR-0205: `POST /v1/mandates/{mandateId}/renew` (If-Match). More time under the same terms;
 * sending any other term with a different value is refused (`mandate_change_requires_consent`).
 */
export const RunMandateRenew = z
  .object({
    expiresAt: Timestamp,
    agentId: Uuid.optional(),
    reviewerAgentId: Uuid.optional(),
    permittedOperations: z
      .array(z.enum(['implement', 'request_review', 'address_findings']))
      .optional(),
    budgetMicros: z.number().int().optional(),
    reviewShareMicros: z.number().int().optional(),
  })
  .strict()
  .meta({ id: 'RunMandateRenew' });
