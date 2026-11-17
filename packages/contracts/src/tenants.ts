import { z } from 'zod';
import { ROLES } from '@aicos/domain';
import { DisplayName, Slug, Timestamp, Uuid } from './common.js';

export const TenantCreate = z
  .object({ slug: Slug, name: DisplayName })
  .strict()
  .meta({ id: 'TenantCreate' });
export type TenantCreate = z.infer<typeof TenantCreate>;

export const Tenant = z
  .object({ id: Uuid, slug: Slug, name: z.string(), role: z.enum(ROLES), createdAt: Timestamp })
  .strict()
  .meta({ id: 'Tenant' });
export type Tenant = z.infer<typeof Tenant>;
