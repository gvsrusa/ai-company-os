import type { Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';

type Trx = Transaction<Schema>;

/**
 * ADR-0158: the open GitHub Issues sync conflicts, joined through their link and task, for the
 * work queue. One row per stored conflict (its id is the queue identity); a resolved conflict is
 * gone, and a later conflict on the same link is its own row. `rid` narrows to one conflict (the
 * one-record lookup); `companyId` and `projectId` filter in the query, before pagination. Local
 * records only: reading never calls the tracker. Read under the caller's RLS.
 */
export async function openTrackerConflicts(
  trx: Trx,
  rid: string | undefined,
  where: { companyId?: string | undefined; projectId?: string | undefined },
) {
  let q = trx
    .selectFrom('tracker_conflicts as c')
    .innerJoin('tracker_links as l', (j) =>
      j.onRef('l.tenant_id', '=', 'c.tenant_id').onRef('l.id', '=', 'c.link_id'),
    )
    .innerJoin('tasks as t', (j) =>
      j.onRef('t.tenant_id', '=', 'c.tenant_id').onRef('t.id', '=', 'c.task_id'),
    )
    .innerJoin('repositories as r', 'r.id', 'l.repository_id')
    .select([
      'c.id',
      'c.version',
      'c.reason',
      'c.detected_at',
      'c.company_id',
      'c.link_id',
      't.id as task_id',
      't.title',
      't.project_id',
      'l.issue_number',
      'l.issue_url',
      'r.owner_name',
      'r.repo_name',
    ])
    .where('c.status', '=', 'open')
    .whereRef('l.task_id', '=', 'c.task_id');
  if (rid) q = q.where('c.id', '=', rid);
  if (where.companyId) q = q.where('c.company_id', '=', where.companyId);
  if (where.projectId) q = q.where('t.project_id', '=', where.projectId);
  return q.orderBy('c.detected_at').orderBy('c.id').execute();
}

/** Why the conflict was recorded, in the item's words (the issue text stays on the task page). */
export const TRACKER_CONFLICT_TEXT = {
  both_changed: 'Both the task and the linked issue changed since the last sync.',
  closed_in_review:
    'The linked issue was closed while the task waits for review; the platform owns acceptance.',
  closed_not_cancellable:
    'The linked issue was closed while the task is running and cannot be cancelled now.',
  task_closed: 'The linked issue changed after the task was accepted or cancelled.',
} as const;
