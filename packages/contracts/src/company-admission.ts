import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { TaskCoordinatorPerson } from './task-coordinator.js';

/**
 * ADR-0194: `PUT /v1/companies/{companyId}/admission`. Pause (`paused: true`) or resume new task
 * runs for one company. Compare-and-set with If-Match on `CompanyAdmission.generation` (`"0"`
 * while no decision exists). Owners and admins only. A reason is always recorded.
 */
export const CompanyAdmissionUpdate = z
  .object({ paused: z.boolean(), reason: z.string().trim().min(1).max(500) })
  .strict()
  .meta({ id: 'CompanyAdmissionUpdate' });

export const CompanyAdmissionDecision = z
  .object({
    generation: z.number().int().positive(),
    paused: z.boolean(),
    reason: z.string(),
    decidedBy: TaskCoordinatorPerson,
    decidedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'CompanyAdmissionDecision' });

/**
 * ADR-0194: `GET /v1/companies/{companyId}/admission`. `generation` 0: the company has never been
 * paused. `inFlight` counts work admitted before the current decision, which a pause does not
 * cancel. `covers` / `doesNotCover` state the exact coverage of the control.
 */
export const CompanyAdmission = z
  .object({
    companyId: Uuid,
    generation: z.number().int().min(0),
    paused: z.boolean(),
    reason: z.string().nullable(),
    decidedBy: TaskCoordinatorPerson.nullable(),
    decidedAt: Timestamp.nullable(),
    history: z.array(CompanyAdmissionDecision).max(20),
    inFlight: z
      .object({
        queuedRuns: z.number().int().min(0),
        runningRuns: z.number().int().min(0),
        leasedPrivateJobs: z.number().int().min(0),
        deferredStarts: z.number().int().min(0),
      })
      .strict(),
    covers: z.array(z.string()),
    doesNotCover: z.array(z.string()),
    changePermitted: z.boolean(),
  })
  .strict()
  .meta({ id: 'CompanyAdmission' });
