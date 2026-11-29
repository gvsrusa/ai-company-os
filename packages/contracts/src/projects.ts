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
    /** Objective this project serves (same company). */
    objectiveId: Uuid.nullable().default(null),
    /**
     * ADR-0171: create the project only when the company has none yet (any status counts);
     * otherwise `first_project_exists` (409) and nothing is created. Onboarding sends it so a
     * teammate's first project is offered instead of a second one.
     */
    onlyIfFirst: z.boolean().optional(),
  })
  .strict()
  .meta({ id: 'ProjectCreate' });
export type ProjectCreate = z.infer<typeof ProjectCreate>;

export const ProjectUpdate = z
  .object({
    name: DisplayName.optional(),
    description: z.string().trim().max(2000).optional(),
    status: ProjectStatus.optional(),
    objectiveId: Uuid.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one of name, description, status, objectiveId is required',
  })
  .meta({ id: 'ProjectUpdate' });
export type ProjectUpdate = z.infer<typeof ProjectUpdate>;

export const Project = z
  .object({
    id: Uuid,
    tenantId: Uuid,
    companyId: Uuid,
    slug: Slug,
    name: z.string(),
    description: z.string(),
    status: ProjectStatus,
    objectiveId: Uuid.nullable(),
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Project' });
export type Project = z.infer<typeof Project>;

export const ProjectPage = pageOf(Project).meta({ id: 'ProjectPage' });
export type ProjectPage = z.infer<typeof ProjectPage>;
