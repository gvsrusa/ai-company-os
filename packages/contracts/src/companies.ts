import { z } from 'zod';
import { COMPANY_STATUSES } from '@aicos/domain';
import { DisplayName, pageOf, Slug, Timestamp, Uuid, Version } from './common.js';

export const CompanyStatus = z.enum(COMPANY_STATUSES);

export const CompanyCreate = z
  .object({ slug: Slug, name: DisplayName, status: CompanyStatus.default('active') })
  .strict()
  .meta({ id: 'CompanyCreate' });
export type CompanyCreate = z.infer<typeof CompanyCreate>;

export const CompanyUpdate = z
  .object({ name: DisplayName.optional(), status: CompanyStatus.optional() })
  .strict()
  .refine((v) => v.name !== undefined || v.status !== undefined, {
    message: 'at least one of name, status is required',
  })
  .meta({ id: 'CompanyUpdate' });
export type CompanyUpdate = z.infer<typeof CompanyUpdate>;

export const Company = z
  .object({
    id: Uuid,
    tenantId: Uuid,
    slug: Slug,
    name: z.string(),
    status: CompanyStatus,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Company' });
export type Company = z.infer<typeof Company>;

export const CompanyPage = pageOf(Company).meta({ id: 'CompanyPage' });
export type CompanyPage = z.infer<typeof CompanyPage>;
