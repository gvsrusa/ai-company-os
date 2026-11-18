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
  })
  .strict()
  .meta({ id: 'Member' });
export const MemberList = z
  .object({ items: z.array(Member) })
  .strict()
  .meta({ id: 'MemberList' });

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
