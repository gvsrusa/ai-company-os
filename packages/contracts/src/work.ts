import { z } from 'zod';
import { Timestamp, Uuid, Version } from './common.js';
import { TaskState } from './runtime.js';

/** Company objectives (PRD ORG-003): versioned goals that projects serve. */
export const ObjectiveStatus = z.enum(['proposed', 'active', 'achieved', 'abandoned']);
const IsoDate = z.iso.date().meta({ example: '2027-03-31' });

export const ObjectiveCreate = z
  .object({
    title: z.string().trim().min(1).max(300),
    description: z.string().trim().max(5000).default(''),
    /** Accountable person: an active tenant member. Defaults to the creator. */
    ownerUserId: Uuid.optional(),
    targetDate: IsoDate.nullable().default(null),
  })
  .strict()
  .meta({ id: 'ObjectiveCreate' });
export const ObjectiveUpdate = z
  .object({
    title: z.string().trim().min(1).max(300).optional(),
    description: z.string().trim().max(5000).optional(),
    ownerUserId: Uuid.optional(),
    /** proposed → active → achieved | abandoned; proposed → abandoned. */
    status: ObjectiveStatus.optional(),
    targetDate: IsoDate.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'at least one field is required',
  })
  .meta({ id: 'ObjectiveUpdate' });
export const Objective = z
  .object({
    id: Uuid,
    companyId: Uuid,
    title: z.string(),
    description: z.string(),
    ownerUserId: Uuid,
    status: ObjectiveStatus,
    targetDate: IsoDate.nullable(),
    createdBy: Uuid,
    version: Version,
    createdAt: Timestamp,
    updatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'Objective' });
export const ObjectiveList = z
  .object({ items: z.array(Objective) })
  .strict()
  .meta({ id: 'ObjectiveList' });
export const ObjectiveDetail = z
  .object({
    objective: Objective,
    projects: z.array(
      z
        .object({
          id: Uuid,
          slug: z.string(),
          name: z.string(),
          status: z.string(),
          /** Task counts keyed by state; states with no tasks are omitted. */
          taskCounts: z.partialRecord(TaskState, z.number().int().positive()),
        })
        .strict(),
    ),
  })
  .strict()
  .meta({ id: 'ObjectiveDetail' });

/** Generic task dependency (ORG-003): `taskId` waits for `dependsOnTaskId` to be accepted. */
export const TaskDependencyCreate = z
  .object({ dependsOnTaskId: Uuid, reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'TaskDependencyCreate' });
export const TaskDependency = z
  .object({ taskId: Uuid, dependsOnTaskId: Uuid, reason: z.string(), createdAt: Timestamp })
  .strict()
  .meta({ id: 'TaskDependency' });
