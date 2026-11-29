import { sql, type Transaction } from 'kysely';
import type { ReviewQuestionSearchQuery, ReviewQuestionSearchResult } from '@aicos/contracts';
import type { DB as Schema } from '@aicos/database';
import { excerpt, likeEscape } from './ranking.js';

type Trx = Transaction<Schema>;

interface Row {
  id: string;
  task_id: string;
  task_title: string;
  project_id: string;
  project_name: string;
  company_id: string;
  company_name: string;
  question: string;
  answer: string | null;
  in_question: boolean;
  in_answer: boolean;
  status: ReviewQuestionSearchResult['status'];
  end_reason: ReviewQuestionSearchResult['endReason'];
  created_at: Date;
  ts_key: string;
  answered_at: Date | null;
  ended_at: Date | null;
  review_transition_id: string;
  review_started_at: Date;
  current: boolean;
  replaces_question_id: string | null;
  replaced_by: string | null;
  returned: boolean;
}

/** ADR-0178: a review question search keyset position (the last row's exact time and id). */
export interface QuestionKey {
  ts: string;
  id: string;
}

/**
 * ADR-0178: the review questions of the tenant whose stored question or answer text contains `q`
 * literally (LIKE metacharacters escaped), read as the caller under RLS: the same rows, joined to
 * the same task, that the task discussion (`GET /v1/tasks/:taskId/review-questions`) returns to
 * them. The project and status filters and the keyset are in the WHERE, before ORDER BY and LIMIT;
 * one row per question (both sides are tested on the same row); newest question first, then id.
 * Whether the question belongs to the review the task is in now, and its successor, are read for
 * the returned rows only. The return reason is not read.
 */
export async function reviewQuestionRows(
  trx: Trx,
  tenantId: string,
  input: Pick<ReviewQuestionSearchQuery, 'q' | 'projectId' | 'status'>,
  after: QuestionKey | null,
  take: number,
): Promise<Row[]> {
  const pat = `%${likeEscape(input.q)}%`;
  const { rows } = await sql<Row>`
    WITH m AS (
      SELECT q.id, q.tenant_id, q.task_id, k.title AS task_title, k.state AS task_state,
             p.id AS project_id, p.name AS project_name, c.id AS company_id, c.name AS company_name,
             q.question, q.answer,
             q.question ILIKE ${pat} ESCAPE '\\' AS in_question,
             coalesce(q.answer ILIKE ${pat} ESCAPE '\\', false) AS in_answer,
             q.status, q.end_reason, q.created_at, q.created_at::text AS ts_key,
             q.answered_at, q.ended_at, q.review_transition_id, x.created_at AS review_started_at,
             q.replaces_question_id, q.return_reason IS NOT NULL AS returned
        FROM task_review_questions q
        JOIN tasks k ON k.tenant_id = q.tenant_id AND k.id = q.task_id
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = q.tenant_id AND c.id = q.company_id
        JOIN task_transitions x ON x.tenant_id = q.tenant_id AND x.id = q.review_transition_id
       WHERE q.tenant_id = ${tenantId}
         AND (q.question ILIKE ${pat} ESCAPE '\\' OR q.answer ILIKE ${pat} ESCAPE '\\')
         ${input.projectId === undefined ? sql`` : sql`AND k.project_id = ${input.projectId}::uuid`}
         ${input.status === undefined ? sql`` : sql`AND q.status = ${input.status}`}
         ${after ? sql`AND (q.created_at, q.id) < (${after.ts}::timestamptz, ${after.id}::uuid)` : sql``}
       ORDER BY q.created_at DESC, q.id DESC
       LIMIT ${take}
    )
    SELECT m.*,
           (m.task_state = 'in_review'
             AND task_review_transition(m.tenant_id, m.task_id) = m.review_transition_id) AS current,
           (SELECT s.id FROM task_review_questions s
             WHERE s.tenant_id = m.tenant_id AND s.replaces_question_id = m.id) AS replaced_by
      FROM m
     ORDER BY m.created_at DESC, m.id DESC`.execute(trx);
  return rows;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function reviewQuestionResult(r: Row, q: string): ReviewQuestionSearchResult {
  const matched = r.in_question && r.in_answer ? 'both' : r.in_question ? 'question' : 'answer';
  return {
    questionId: r.id,
    taskId: r.task_id,
    taskTitle: r.task_title,
    projectId: r.project_id,
    projectName: r.project_name,
    companyId: r.company_id,
    companyName: r.company_name,
    matched,
    excerpt: excerpt(matched === 'answer' ? (r.answer ?? '') : r.question, q),
    status: r.status,
    endReason: r.end_reason,
    askedAt: new Date(r.created_at).toISOString(),
    answeredAt: iso(r.answered_at),
    endedAt: iso(r.ended_at),
    reviewTransitionId: r.review_transition_id,
    reviewStartedAt: new Date(r.review_started_at).toISOString(),
    current: r.current,
    replacesQuestionId: r.replaces_question_id,
    replacedByQuestionId: r.replaced_by,
    returned: r.returned,
  };
}
