import { z } from 'zod';
import { MEMBERSHIP_STATES, ROLES } from '@aicos/domain';
import { Slug, Uuid } from './common.js';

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
