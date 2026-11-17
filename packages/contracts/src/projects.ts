import { z } from 'zod';
import { PROJECT_STATUSES } from '@aicos/domain';
import { DisplayName, pageOf, Slug, Timestamp, Uuid, Version } from './common.js';

export const ProjectStatus = z.enum(PROJECT_STATUSES);

export const ProjectCreate = z
  .object({
    slug: Slug,
    name: DisplayName,
    description: z.string().trim().max(2000).default(''),
    status: ProjectStatus.default('active'),
  })
  .strict()
  .meta({ id: 'ProjectCreate' });
export type ProjectCreate = z.infer<typeof ProjectCreate>;

export const Project = z
  .object({
    id: Uuid,
    tenantId: Uuid,
    companyId: Uuid,
    slug: Slug,
    name: z.string(),
    description: z.string(),
    status: ProjectStatus,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Project' });
export type Project = z.infer<typeof Project>;

export const ProjectPage = pageOf(Project).meta({ id: 'ProjectPage' });
export type ProjectPage = z.infer<typeof ProjectPage>;
