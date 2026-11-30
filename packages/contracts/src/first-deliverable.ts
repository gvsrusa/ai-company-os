import { z } from 'zod';
import { Timestamp, Uuid } from './common.js';
import { CodingSetupNextTask, CodingSetupStep } from './work.js';
import { ProjectStatus } from './projects.js';

const Named = z.object({ id: Uuid, name: z.string() }).strict();

/**
 * ADR-0138: `?project=` asks for that project's next step instead of the most recent one.
 * ADR-0171: `?company=` asks to offer the first project of that company.
 */
export const FirstDeliverableQuery = z
  .object({ project: Uuid.optional(), company: Uuid.optional() })
  .strict()
  .meta({ id: 'FirstDeliverableQuery' });

/** A project whose first deliverable nobody has accepted yet (no project activation). */
export const FirstDeliverableCandidate = z
  .object({
    project: Named,
    company: Named,
    /** The newest change to the project or one of its tasks. */
    lastActivityAt: Timestamp,
  })
  .strict()
  .meta({ id: 'FirstDeliverableCandidate' });

/**
 * ADR-0138: where to continue the first deliverable from organization Home. `candidates` are the
 * tenant's projects (not archived) without a human acceptance of any of their tasks, newest
 * activity first, at most 25 (`more` when others exist). `selected` is one of them with its
 * checklist's next step, read by the project checklist itself (`CodingSetup`), so it says what the
 * Tasks tab says. `accepted` names the project asked for (or about to be shown) whose first
 * deliverable was accepted since, for example by a teammate in another tab. Reading this starts
 * nothing: no check, preview side effect or run.
 */
export const FirstDeliverableResume = z
  .object({
    candidates: z.array(FirstDeliverableCandidate),
    more: z.boolean(),
    selected: z
      .object({
        project: Named,
        company: Named,
        /** Steps done (or not needed) of `total`. */
        done: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        /** Delivery started: a coding run exists and the scan is not looking for another task. */
        delivering: z.boolean(),
        /** The first step still to do, else the first one waiting; null when none is left. */
        next: CodingSetupStep.nullable(),
        /**
         * ADR-0144: the step whose next action Home links to: the first step to do, else a done
         * step that still offers its action (a clean run preview offers the start, with the
         * employee and repository it judged); null when no step offers one.
         */
        actionStep: CodingSetupStep.nullable(),
        /**
         * ADR-0187: the project's Next task as its checklist treats it (`CodingSetup.nextTask`),
         * so Home names the task it follows; null when none is chosen. Optional so a client
         * reads a server from before ADR-0187.
         */
        nextTask: CodingSetupNextTask.nullable().optional(),
      })
      .strict()
      .nullable(),
    accepted: z
      .object({
        project: Named,
        company: Named,
        taskId: Uuid,
        taskTitle: z.string(),
        acceptedBy: Uuid,
        acceptedAt: Timestamp,
      })
      .strict()
      .nullable(),
    /**
     * ADR-0171: companies (not archived) that have never had a project, by name, at most 25
     * (`more` when others exist): Home offers to create the first project in one of them. A
     * project of any status, archived or accepted, counts. `chosen` is the company asked for
     * when it qualifies, else the first by name; null when none qualifies. `created` answers a
     * company asked for that has a project now (a teammate created it): its newest project, so
     * Home offers that one instead of creating another.
     */
    firstProject: z
      .object({
        companies: z.array(Named),
        more: z.boolean(),
        chosen: Named.nullable(),
        created: z
          .object({ company: Named, project: Named, status: ProjectStatus })
          .strict()
          .nullable(),
      })
      .strict(),
    generatedAt: Timestamp,
  })
  .strict()
  .meta({ id: 'FirstDeliverableResume' });
