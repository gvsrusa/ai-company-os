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
    /**
     * The latest reinstatement while the membership is active again (ADR-0101), else null. Like
     * `suspension`, only owners and admins see it; everyone else sees null.
     */
    reinstatement: z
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
    /**
     * ADR-0145: ready plans whose decision waits for them (the latest handoff names them, or
     * they drafted a plan never handed off). Suspended, these fall to owners and admins.
     */
    readyPlans: z.array(
      z
        .object({
          draftId: Uuid,
          objectiveId: Uuid,
          title: z.string(),
          projectName: z.string(),
          companyId: Uuid,
          companyName: z.string(),
          heldAs: z.enum(['creator', 'assignee']),
        })
        .strict(),
    ),
    /** True when more held ready plans exist than are listed (at most 100 are). */
    readyPlansTruncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'MemberSuspensionImpact' });

/**
 * An owner reinstates a suspended teammate (ADR-0101); If-Match carries the member version.
 * `confirmRole` must name the retained role when it is `owner` or `admin`: restoring elevated
 * access is confirmed explicitly, never implied.
 */
export const MemberReinstate = z
  .object({
    reason: z.string().trim().min(1).max(500),
    confirmRole: z.enum(['owner', 'admin']).optional(),
  })
  .strict()
  .meta({ id: 'MemberReinstate' });

/**
 * What reinstating a member restores (ADR-0101), shown before an owner confirms: the retained
 * role and design roles, and the open tasks still naming them reviewer, which become theirs to
 * decide again. A task reassigned during the suspension stays with its new reviewer and is not
 * listed.
 */
export const MemberReinstatementImpact = z
  .object({
    member: Member,
    /** False unless the membership is suspended with an open suspension record. */
    canReinstate: z.boolean(),
    /** Why `canReinstate` is false; null when it is true. */
    blockedReason: z.string().nullable(),
    /** True for an owner or admin: the confirmation must name the role (`confirmRole`). */
    elevatedRole: z.boolean(),
    /** True when the retained role may decide reviews (named reviews become actionable). */
    roleCanReview: z.boolean(),
    namedReviews: MemberSuspensionImpact.shape.namedReviews,
    /** True when more open named reviews exist than are listed (at most 100 are). */
    namedReviewsTruncated: z.boolean(),
    /** ADR-0145: True when the retained role may apply plans (held plans become theirs again). */
    roleCanApplyPlans: z.boolean(),
    /**
     * ADR-0145: ready plans they still hold (not handed to someone else meanwhile), which wait
     * for them again once reinstated when `roleCanApplyPlans`.
     */
    readyPlans: MemberSuspensionImpact.shape.readyPlans,
    readyPlansTruncated: z.boolean(),
  })
  .strict()
  .meta({ id: 'MemberReinstatementImpact' });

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
/**
 * ADR-0150: newest first by (created_at, id). `status=open` keeps only invitations that are
 * neither redeemed nor revoked and not yet expired, filtered before the page limit. Neither the
 * code nor its digest is ever listed.
 */
export const InvitationListQuery = z
  .object({
    status: z.enum(['open']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(100),
  })
  .strict()
  .meta({ id: 'InvitationListQuery' });
export const InvitationList = z
  .object({ items: z.array(Invitation), nextCursor: z.string().nullable() })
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
