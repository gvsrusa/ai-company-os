import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * ADR-0204: the kinds of runtime component recorded for each executed sandboxed job, reported by
 * private worker hosts, and accepted in an operator's retirement.
 */
export const RUNTIME_COMPONENT_KINDS = [
  'sandbox_image',
  'test_runner',
  'container_engine',
  'container_runtime',
  'host_kernel',
  'browser',
] as const;
export const RuntimeComponentKind = z
  .enum(RUNTIME_COMPONENT_KINDS)
  .meta({ id: 'RuntimeComponentKind' });

const Version = z
  .string()
  .min(1)
  .max(300)
  .refine((v) => !/\p{Cc}/u.test(v), 'no control characters');

/** One component as the executing host reported it (exact version string). */
export const RuntimeComponent = z
  .object({ kind: RuntimeComponentKind, version: Version })
  .strict()
  .meta({ id: 'RuntimeComponent' });

/** A reported component, marked when the operator retired that exact version. */
export const ReportedRuntimeComponent = RuntimeComponent.extend({ retired: z.boolean() })
  .strict()
  .meta({ id: 'ReportedRuntimeComponent' });

/**
 * What a private worker host last reported it runs sandboxed jobs on. `null` where it is used
 * means the host never reported (unknown inventory).
 */
export const WorkerRuntimeInventory = z
  .object({ reportedAt: Timestamp, components: z.array(ReportedRuntimeComponent).max(16) })
  .strict()
  .meta({ id: 'WorkerRuntimeInventory' });

/** A retirement in force, as sent to a worker that reported its components. */
export const RuntimeRetirementNotice = z
  .object({ kind: RuntimeComponentKind, version: Version, reason: z.string() })
  .strict()
  .meta({ id: 'RuntimeRetirementNotice' });

export const RuntimeExposureQuery = z
  .object({
    kind: RuntimeComponentKind,
    version: Version,
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .strict()
  .meta({ id: 'RuntimeExposureQuery' });

/** One run of the company that executed the component, with how often and where. */
export const RuntimeExposureRun = z
  .object({
    runId: Uuid,
    taskId: Uuid,
    state: z.string(),
    executors: z.array(z.enum(['platform', 'pool'])).min(1),
    executions: z.number().int().positive(),
    lastExecutedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'RuntimeExposureRun' });

/**
 * ADR-0204: the company's runs that executed one exact component, most recent first. `retirement`
 * is the operator's retirement in force for it, if any.
 */
export const RuntimeExposure = z
  .object({
    companyId: Uuid,
    kind: RuntimeComponentKind,
    version: z.string(),
    retirement: z.object({ reason: z.string(), retiredAt: Timestamp }).strict().nullable(),
    items: z.array(RuntimeExposureRun),
    nextCursor: z.string().nullable(),
  })
  .strict()
  .meta({ id: 'RuntimeExposure' });
