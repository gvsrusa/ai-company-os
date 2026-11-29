import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

// ------------------------------------------------------------------ reviewer eligibility (ADR-0094)
/**
 * Why a named reviewer cannot decide a review: they are not (or no longer) a member here, their
 * membership is suspended or still an invitation, their role does not hold `task.review` (an
 * auditor), or the id is the tenant's service principal, which is not a person.
 */
export const ReviewerIneligibleReason = z.enum([
  'not_a_member',
  'suspended',
  'invited',
  'role_cannot_review',
  'service_principal',
]);

/**
 * The people a review may be assigned to: active members whose role holds `task.review`. The
 * same role set the assignment writes enforce, so a picker built from it offers nobody the API
 * would refuse. The caller's own self-nomination rule (members cannot name themselves) still
 * applies on write.
 */
export const ReviewerCandidates = z
  .object({
    /** Membership roles that may review work, as the role matrix grants `task.review`. */
    roles: z.array(z.enum(['owner', 'admin', 'member', 'auditor'])),
    items: z.array(
      z
        .object({
          userId: Uuid,
          displayName: z.string(),
          role: z.enum(['owner', 'admin', 'member', 'auditor']),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ReviewerCandidates' });

/**
 * A task's reviewer assignment as it stands now. `ineligible` means a reviewer is named who can
 * no longer decide the review; it stays named (and visible) until a person changes it, and
 * `mayReassign` says whether the caller may (the reviewer themselves, an owner or an admin, with
 * the task's version). Reassigning grants no review authority of its own.
 */
export const ReviewerAssignment = z
  .object({
    taskId: Uuid,
    taskVersion: z.number().int(),
    taskState: z.string(),
    reviewerUserId: Uuid.nullable(),
    status: z.enum(['none', 'eligible', 'ineligible']),
    reason: ReviewerIneligibleReason.nullable(),
    /** The reason in words, for the task page and the work queue. */
    detail: z.string().nullable(),
    mayReassign: z.boolean(),
    observedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'ReviewerAssignment' });
