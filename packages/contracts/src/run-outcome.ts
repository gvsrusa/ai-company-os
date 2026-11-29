import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';

/**
 * What the outcome reconciler last saw of a dispatched run's workflow (ADR-0093). `watching`:
 * the workflow is running; `unknown`: the execution service was unreachable or has no history of
 * the workflow, so the outcome is not known and the run stays open; `recovered`: the workflow
 * ended without recording an outcome and the run was failed with the observed reason; `closed`:
 * the run recorded its own outcome. `workflowStatus` is Temporal's status name, `NOT_FOUND` or
 * `UNREACHABLE`; `detail` is diagnostic text from the execution service (plain text, untrusted).
 */
export const RunOutcomeCheck = z
  .object({
    runId: Uuid,
    state: z.enum(['watching', 'unknown', 'recovered', 'closed']),
    workflowStatus: z.string().nullable(),
    detail: z.string().nullable(),
    checks: z.number().int().nonnegative(),
    firstCheckedAt: Timestamp.nullable(),
    lastCheckedAt: Timestamp.nullable(),
    /** When it is looked at again; null once the run has ended. */
    nextCheckAt: Timestamp.nullable(),
    recoveredAt: Timestamp.nullable(),
  })
  .strict()
  .meta({ id: 'RunOutcomeCheck' });
