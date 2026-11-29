import type { Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { isRole } from '@aicos/domain';
import {
  failedHandoffs,
  reworkRequests as requestsOf,
  type DB as Schema,
  type ReworkRequest as Stored,
  type ReworkStrandedReason,
} from '@aicos/database';

type Trx = Transaction<Schema>;
export { failedHandoffs, type ReworkStrandedReason };

const TEXT: Record<ReworkStrandedReason, string> = {
  not_a_member: 'is no longer a member',
  suspended: 'is suspended',
  invited: 'has not joined yet',
  role_cannot_start_runs: 'is in a role that cannot start runs',
};

/** The platform's policy: whether a role holds `run.start`. */
export const mayStartRuns = (r: string) => isRole(r) && can(r, 'run.start');

export interface ReworkRequest extends Stored {
  strandedText: string;
}

/**
 * Requested rework waiting for its replacement run (ADR-0112), read from the records on every
 * call (packages/database rework-requests.ts, shared with the worker's push planner, ADR-0117).
 * A request is a Ready task's latest in review → ready transition, while:
 *
 * - no run was queued on that feedback (`agent_runs.feedback_transition_id`), except runs the
 *   dispatch refused (outcome `dispatch_failed`: the run never started and the task went back to
 *   Ready, so the request stands again, saying why);
 * - the task has no actionable failed handoff (the handoff item asks for the same start).
 *
 * The task leaving Ready (a start, cancellation, blocking) or a newer rework replaces it. It goes
 * to the reviewed run's human initiator, else the task's creator, while they are an active member
 * whose role holds `run.start`; otherwise to owners and admins. An ordinary Ready task (never sent
 * back, or whose rework already has its run) is never one. RLS applies.
 */
export async function reworkRequests(
  trx: Trx,
  opts: { taskId?: string } = {},
): Promise<ReworkRequest[]> {
  return (await requestsOf(trx, { ...opts, mayStartRuns })).map((r) => ({
    ...r,
    strandedText: r.stranded ? TEXT[r.stranded] : '',
  }));
}

/** Whether `userId` (with `callerRole`) receives the request; receiving it grants nothing. */
export const receivesRework = (r: Stored, userId: string, callerRole: string) =>
  r.stranded === null
    ? r.responsible === userId
    : (callerRole === 'owner' || callerRole === 'admin') && mayStartRuns(callerRole);

/** The reason a passed-over person cannot start it, in words. */
export const reworkReasonText = (reason: ReworkStrandedReason) => TEXT[reason];
