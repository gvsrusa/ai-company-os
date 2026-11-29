import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

/**
 * Review handoffs (ADR-0109): a task's reviewer changed while the task was already in review,
 * so the incoming reviewer acquired an open review nobody told them about. Shared by the API
 * (recording the event, the push sender's send-time check) and the worker (push planning).
 */

/** The outbox event recorded, in the update's transaction, only when the reviewer id changes. */
export const REVIEWER_CHANGED_EVENT = 'TaskReviewerChanged';

const UUID_RE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const HANDOFF = new RegExp(`^review_handoff:task:(${UUID_RE}):(${UUID_RE}):a([1-9][0-9]{0,9})$`);

/**
 * A handoff's push episode: the task, its review-entry transition and the assignment version
 * (`tasks.reviewer_assigned_version`). A replayed event or an edit that keeps the reviewer
 * names the same episode; a later reassignment, or a new entry into review, a new one.
 */
export const reviewHandoffEpisode = (
  taskId: string,
  transitionId: string,
  assignedVersion: number,
) => `review_handoff:task:${taskId}:${transitionId}:a${assignedVersion}`;

/** The parts of a handoff episode, or null for any other episode. */
export function reviewHandoffOf(
  episode: string,
): { taskId: string; transitionId: string; assignedVersion: number; taskEpisode: string } | null {
  const m = HANDOFF.exec(episode);
  if (!m) return null;
  const [, taskId, transitionId, v] = m as unknown as [string, string, string, string];
  return {
    taskId,
    transitionId,
    assignedVersion: Number(v),
    // The ordinary review push of the same entry (apps/worker push-plan `taskEpisode`).
    taskEpisode: `task:${taskId}:${transitionId}`,
  };
}

/**
 * The task's current review handoff, as it stands now: the task is in review, entered through a
 * recorded transition, and its named reviewer was assigned (in a later transaction) after that
 * entry. Null otherwise: no reviewer, a reviewer named before the review began (the ordinary
 * review push covers them), or an assignment the database never recorded (rows from before
 * migration 0095). Timestamps are compared in SQL (a timestamp read into JS loses microseconds).
 */
export async function currentReviewHandoff(
  trx: Transaction<DB>,
  taskId: string,
): Promise<{ episode: string; reviewerUserId: string; companyId: string } | null> {
  const r = await sql<{
    company_id: string;
    reviewer_user_id: string;
    reviewer_assigned_version: number;
    transition_id: string;
  }>`
    SELECT t.company_id, t.reviewer_user_id, t.reviewer_assigned_version, x.id AS transition_id
      FROM tasks t
      CROSS JOIN LATERAL (
        SELECT x.id, x.created_at FROM task_transitions x
         WHERE x.task_id = t.id AND x.to_state = 'in_review'
         ORDER BY x.created_at DESC, x.id DESC LIMIT 1) x
     WHERE t.id = ${taskId}::uuid AND t.state = 'in_review'
       AND t.reviewer_user_id IS NOT NULL AND t.reviewer_assigned_version IS NOT NULL
       AND t.reviewer_assigned_at > x.created_at`.execute(trx);
  const row = r.rows[0];
  if (!row) return null;
  return {
    episode: reviewHandoffEpisode(taskId, row.transition_id, row.reviewer_assigned_version),
    reviewerUserId: row.reviewer_user_id,
    companyId: row.company_id,
  };
}
