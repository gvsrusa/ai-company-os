import type { Transaction } from 'kysely';
import { REVIEWER_CHANGED_EVENT, type DB } from '@aicos/database';

/**
 * ADR-0109: records `TaskReviewerChanged` in the task update's own transaction, only when the
 * reviewer id actually changed (saving the same reviewer again, or editing only the title,
 * records nothing). The push planner turns it into one ordinary review alert for the incoming
 * reviewer when the task is already in review; everything else about the event is decided at
 * planning and send time from the task as it stands. Ids and the version only: no content.
 */
export async function recordReviewerChange(
  trx: Transaction<DB>,
  ctx: { scope: { tenantId: string; userId: string }; correlationId: string },
  before: { id: string; reviewer_user_id: string | null },
  after: { version: number; reviewer_user_id: string | null; state: string },
): Promise<void> {
  if (before.reviewer_user_id === after.reviewer_user_id) return;
  await trx
    .insertInto('outbox_events')
    .values({
      tenant_id: ctx.scope.tenantId,
      event_type: REVIEWER_CHANGED_EVENT,
      aggregate_type: 'task',
      aggregate_id: before.id,
      aggregate_version: 1,
      payload: JSON.stringify({
        taskId: before.id,
        version: after.version,
        state: after.state,
        fromReviewerUserId: before.reviewer_user_id,
        reviewerUserId: after.reviewer_user_id,
        correlationId: ctx.correlationId,
        actorId: ctx.scope.userId,
      }),
    })
    .execute();
}
