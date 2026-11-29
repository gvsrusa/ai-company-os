import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

/**
 * Open provider questions and who must answer them (ADR-0117, ADR-0125), read from the records on
 * every call. Shared by the API's work queue, its decision endpoint and push sender, and by the
 * worker's push planner, so who answers a question is decided by one calculation everywhere. The
 * role check (`catalog.write`) is the caller's policy, passed in: this package does not depend on
 * authz. RLS applies.
 */

type Trx = Transaction<DB>;

/** Whether a role may record the answer (`catalog.write`), from the caller's policy. */
export type MayAnswer = (role: string) => boolean;

/** Why the person a question is assigned to cannot answer it now. */
export type QuestionStranded = 'not_a_member' | 'suspended' | 'invited' | 'role_cannot_answer';

export interface QuestionAssignment {
  id: string;
  assigneeId: string;
  previousAssigneeId: string;
  assignedBy: string;
  kind: 'handoff' | 'recovery';
  reason: string;
  createdAt: Date;
}

export interface OpenQuestion {
  requestId: string;
  companyId: string;
  title: string;
  requestedBy: string;
  requestVersion: number;
  requesterProjectId: string;
  requesterName: string;
  providerProjectId: string;
  providerName: string;
  /** The clarification decision that asked it: the question's identity. */
  decisionId: string;
  askedBy: string;
  /** Untrusted provider text. */
  text: string;
  askedAt: Date;
  /** The latest assignment of this question; null while the requester holds it. */
  assignment: QuestionAssignment | null;
  /** Who answers it: the latest assignee, else the requester. */
  assigneeId: string;
}

/**
 * Capability requests in `needs_clarification`, each with its open question (the latest decision
 * into that state: a second question after an answer is a new decision) and that question's
 * latest assignment. A later question starts with no assignment, so it is the requester's again.
 * Narrowed to one request and/or to the questions one person holds.
 */
export async function openQuestions(
  trx: Trx,
  opts: { requestId?: string; assigneeId?: string } = {},
): Promise<OpenQuestion[]> {
  const { requestId, assigneeId } = opts;
  const rows = await trx
    .selectFrom('capability_requests as c')
    .innerJoin('projects as rp', 'rp.id', 'c.requester_project_id')
    .innerJoin('projects as pp', 'pp.id', 'c.provider_project_id')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('capability_decisions')
          .distinctOn('request_id')
          .select(['request_id', 'id', 'actor_id', 'reason', 'created_at'])
          .where('to_state', '=', 'needs_clarification')
          .$if(requestId !== undefined, (q) => q.where('request_id', '=', requestId ?? ''))
          .orderBy('request_id')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .as('d'),
      (j) => j.onRef('d.request_id', '=', 'c.id'),
    )
    .leftJoinLateral(
      (eb) =>
        eb
          .selectFrom('capability_question_assignments as qa')
          .select([
            'qa.id',
            'qa.assignee_id',
            'qa.previous_assignee_id',
            'qa.assigned_by',
            'qa.kind',
            'qa.reason',
            'qa.created_at',
          ])
          .whereRef('qa.decision_id', '=', 'd.id')
          .orderBy('qa.created_at', 'desc')
          .orderBy('qa.id', 'desc')
          .limit(1)
          .as('a'),
      (j) => j.onTrue(),
    )
    .select([
      'c.id',
      'c.company_id',
      'c.title',
      'c.requested_by',
      'c.version',
      'c.requester_project_id',
      'rp.name as requester_name',
      'c.provider_project_id',
      'pp.name as provider_name',
      'd.id as decision_id',
      'd.actor_id',
      'd.reason',
      'd.created_at',
      'a.id as assignment_id',
      'a.assignee_id',
      'a.previous_assignee_id',
      'a.assigned_by',
      'a.kind as assignment_kind',
      'a.reason as assignment_reason',
      'a.created_at as assigned_at',
    ])
    .where('c.state', '=', 'needs_clarification')
    .$if(requestId !== undefined, (q) => q.where('c.id', '=', requestId ?? ''))
    .$if(assigneeId !== undefined, (q) =>
      q.where(sql<string>`coalesce(a.assignee_id, c.requested_by)`, '=', assigneeId ?? ''),
    )
    .execute();
  return rows.map((r) => ({
    requestId: r.id,
    companyId: r.company_id,
    title: r.title,
    requestedBy: r.requested_by,
    requestVersion: r.version,
    requesterProjectId: r.requester_project_id,
    requesterName: r.requester_name,
    providerProjectId: r.provider_project_id,
    providerName: r.provider_name,
    decisionId: r.decision_id,
    askedBy: r.actor_id,
    text: r.reason,
    askedAt: r.created_at,
    assignment:
      r.assignment_id && r.assignee_id && r.previous_assignee_id && r.assigned_by && r.assigned_at
        ? {
            id: r.assignment_id,
            assigneeId: r.assignee_id,
            previousAssigneeId: r.previous_assignee_id,
            assignedBy: r.assigned_by,
            kind: r.assignment_kind as 'handoff' | 'recovery',
            reason: r.assignment_reason ?? '',
            createdAt: r.assigned_at,
          }
        : null,
    assigneeId: r.assignee_id ?? r.requested_by,
  }));
}

/** The open question of one request, or null when it is not waiting on one. */
export async function openQuestion(trx: Trx, requestId: string): Promise<OpenQuestion | null> {
  return (await openQuestions(trx, { requestId }))[0] ?? null;
}

/** Null when the membership may answer (an active member whose role holds `catalog.write`). */
export function cannotAnswer(
  m: { role: string; state: string } | undefined,
  mayAnswer: MayAnswer,
): QuestionStranded | null {
  if (!m || m.role === 'service') return 'not_a_member';
  if (m.state === 'suspended') return 'suspended';
  if (m.state !== 'active') return 'invited';
  return mayAnswer(m.role) ? null : 'role_cannot_answer';
}

/**
 * Whether the question's assignee can answer it now, read from their membership in the current
 * tenant: null when they can, otherwise why not. The one responsibility check (ADR-0125): the
 * work queue gives the item only to an assignee who can, the decision endpoint takes the answer
 * only from them, the planner plans only for them, and an owner may recover only a stranded one.
 */
export async function questionStranded(
  trx: Trx,
  q: Pick<OpenQuestion, 'assigneeId'>,
  mayAnswer: MayAnswer,
): Promise<QuestionStranded | null> {
  const m = await trx
    .selectFrom('memberships')
    .select(['role', 'state'])
    .where('user_id', '=', q.assigneeId)
    .where('tenant_id', '=', sql<string>`auth.current_tenant_id()`)
    .executeTakeFirst();
  return cannotAnswer(m, mayAnswer);
}

/** A question's push episode (ADR-0125): the question and who holds it. */
export const questionEpisode = (q: Pick<OpenQuestion, 'decisionId' | 'assignment'>) =>
  `question:${q.decisionId}:${q.assignment?.id ?? 'requester'}`;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const QUESTION_EPISODE = new RegExp(`^question:(${UUID}):(${UUID}|requester)$`);
/** The question and assignment (null: the requester) a delivery's episode names. */
export function questionEpisodeOf(
  episode: string,
): { decisionId: string; assignmentId: string | null } | null {
  const [, decisionId, holder] = QUESTION_EPISODE.exec(episode) ?? [];
  if (!decisionId || !holder) return null;
  return { decisionId, assignmentId: holder === 'requester' ? null : holder };
}

/**
 * Why a stranded question's holder lost the ability to answer (ADR-0130): the reason, and for a
 * suspension the open suspension that caused it. Null when the holder can answer. Read with
 * `questionStranded`, the one responsibility check, so the owner's recovery item, its single
 * lookup and its push delivery agree on whether a question is stranded.
 */
export interface StrandedCause {
  reason: QuestionStranded;
  /** The holder's open suspension (not yet ended by a reinstatement); null for other reasons. */
  suspensionId: string | null;
  /** When eligibility was lost, where the records say so (the suspension); else null. */
  since: Date | null;
}

export async function strandedCause(
  trx: Trx,
  q: Pick<OpenQuestion, 'assigneeId'>,
  mayAnswer: MayAnswer,
): Promise<StrandedCause | null> {
  const reason = await questionStranded(trx, q, mayAnswer);
  if (reason === null) return null;
  if (reason !== 'suspended') return { reason, suspensionId: null, since: null };
  const s = await trx
    .selectFrom('membership_suspensions as s')
    .select(['s.id', 's.created_at'])
    .where('s.user_id', '=', q.assigneeId)
    .where('s.tenant_id', '=', sql<string>`auth.current_tenant_id()`)
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('membership_reinstatements as r')
            .select('r.id')
            .whereRef('r.tenant_id', '=', 's.tenant_id')
            .whereRef('r.suspension_id', '=', 's.id'),
        ),
      ),
    )
    .orderBy('s.created_at', 'desc')
    .orderBy('s.id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return { reason, suspensionId: s?.id ?? null, since: s?.created_at ?? null };
}

/**
 * A stranded question's push episode (ADR-0130): the question, its assignment and the loss of
 * eligibility (the open suspension, or the reason), so a replay plans nothing new and a later,
 * separate suspension is a new episode.
 */
export const strandedEpisode = (
  q: { decisionId: string; assignment: { id: string } | null },
  cause: Pick<StrandedCause, 'reason' | 'suspensionId'>,
) =>
  `stranded:${q.decisionId}:${q.assignment?.id ?? 'requester'}:${cause.suspensionId ?? cause.reason}`;

const STRANDED_EPISODE = new RegExp(
  `^stranded:(${UUID}):(${UUID}|requester):(${UUID}|role_cannot_answer|not_a_member|invited)$`,
);
/** Whether a delivery's episode is a stranded question's (ADR-0130). */
export const isStrandedEpisode = (episode: string) => STRANDED_EPISODE.test(episode);
