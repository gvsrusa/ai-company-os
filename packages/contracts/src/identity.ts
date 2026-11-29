import { z } from 'zod';
import { MEMBERSHIP_STATES, ROLES } from '@aicos/domain';
import { Slug, Uuid } from './common.js';
import { DesignRole } from './design-system.js';

export const MembershipSummary = z
  .object({
    tenantId: Uuid,
    tenantSlug: Slug,
    tenantName: z.string(),
    role: z.enum(ROLES),
    state: z.enum(MEMBERSHIP_STATES),
  })
  .strict()
  .meta({ id: 'MembershipSummary' });

export const Me = z
  .object({ id: Uuid, displayName: z.string(), memberships: z.array(MembershipSummary) })
  .strict()
  .meta({ id: 'Me' });
export type Me = z.infer<typeof Me>;

/** One membership of the current tenant, with the person's display name (people pickers). */
export const Member = z
  .object({
    userId: Uuid,
    displayName: z.string(),
    role: z.enum(ROLES),
    state: z.enum(MEMBERSHIP_STATES),
    /** Design roles held in this tenant (DES-002). */
    designRoles: z.array(DesignRole),
    /** The membership's version: If-Match of a suspension (ADR-0096). */
    version: z.number().int().positive(),
    /** The latest suspension while the membership is suspended (ADR-0096), else null. */
    suspension: z
      .object({ by: Uuid, reason: z.string(), at: z.iso.datetime({ offset: true }) })
      .strict()
      .nullable(),
  })
  .strict()
  .meta({ id: 'Member' });
export const MemberList = z
  .object({ items: z.array(Member) })
  .strict()
  .meta({ id: 'MemberList' });

/** An owner suspends a teammate's membership (ADR-0096); If-Match carries the member version. */
export const MemberSuspend = z
  .object({ reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'MemberSuspend' });

/**
 * What suspending a member leaves behind (ADR-0096), shown before an owner confirms: the open
 * tasks that name them reviewer, which an owner or admin then reassigns. Nothing is reassigned
 * automatically.
 */
export const MemberSuspensionImpact = z
  .object({
    member: Member,
    /** False for yourself, the service identity, or a membership that is not active. */
    canSuspend: z.boolean(),
    /** Why `canSuspend` is false; null when it is true. */
    blockedReason: z.string().nullable(),
    namedReviews: z.array(
      z
        .object({
          taskId: Uuid,
          title: z.string(),
          state: z.string(),
          companyId: Uuid,
          companyName: z.string(),
        })
        .strict(),
    ),
    /** True when more open named reviews exist than are listed (at most 100 are). */
    namedReviewsTruncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'MemberSuspensionImpact' });

export const InvitationCreate = z
  .object({
    role: z.enum(['admin', 'member', 'auditor']),
    note: z.string().trim().max(200).default(''),
    expiresInHours: z.number().int().min(1).max(336).default(72),
  })
  .strict()
  .meta({ id: 'InvitationCreate' });
export const Invitation = z
  .object({
    id: Uuid,
    role: z.enum(['admin', 'member', 'auditor']),
    note: z.string(),
    expiresAt: z.iso.datetime({ offset: true }),
    createdAt: z.iso.datetime({ offset: true }),
    status: z.enum(['open', 'redeemed', 'revoked', 'expired']),
  })
  .strict()
  .meta({ id: 'Invitation' });
/** Returned once at creation. The code is never stored or shown again (only its hash is kept). */
export const InvitationCreated = Invitation.extend({ code: z.string() })
  .strict()
  .meta({ id: 'InvitationCreated' });
export const InvitationList = z
  .object({ items: z.array(Invitation) })
  .strict()
  .meta({ id: 'InvitationList' });
export const InvitationRedeem = z
  .object({ code: z.string().trim().min(20).max(100) })
  .strict()
  .meta({ id: 'InvitationRedeem' });
export const InvitationRedeemed = z
  .object({ tenantId: Uuid })
  .strict()
  .meta({ id: 'InvitationRedeemed' });
