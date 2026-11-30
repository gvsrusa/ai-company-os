import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import {
  CHANGE_REVIEW_TOKEN_TTL_HOURS,
  CHANGES_MAX_WINDOW_DAYS,
  type ChangeItem,
  type ChangeReviewCreate,
  type ChangeReviewResult,
  type ChangesPage,
  type ChangesQuery,
} from '@aicos/contracts';
import { DomainError, type RunOutcome, type TaskState } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';

type Item = z.infer<typeof ChangeItem>;
type Query = z.infer<typeof ChangesQuery>;
type ReviewBody = z.infer<typeof ChangeReviewCreate>;
type SourceType = Item['source']['type'];

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const invalidCursor = () => new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCE_TYPES: readonly SourceType[] = [
  'task_transition',
  'run_event',
  'pull_request',
  'evidence_record',
  'pull_request_state_change',
  'pull_request_webhook_event',
  'design_review',
  'capability_decision',
  'requirement_decision',
  'requirement_carry_forward',
  'task_follow_up',
  // ADR-0158: appended, so review tokens sealed before keep their indexes.
  'plan_review_question',
  'plan_review_answer',
  // ADR-0188: appended likewise.
  'task_review_question',
  'task_review_answer',
  'task_review_return',
];

/** Where a paging session stands: its fixed upper bound and the last entry it returned. */
interface Position {
  /** The window's upper bound (inclusive), PostgreSQL timestamptz text. */
  until: string;
  ts: string;
  type: SourceType;
  id: string;
}

const isPosition = (v: unknown): v is Position => {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.until === 'string' &&
    typeof p.ts === 'string' &&
    typeof p.id === 'string' &&
    UUID.test(p.id) &&
    SOURCE_TYPES.includes(p.type as SourceType) &&
    !Number.isNaN(Date.parse(p.until)) &&
    !Number.isNaN(Date.parse(p.ts))
  );
};

/**
 * ADR-0135: what a review token carries: the entries one page returned (source type as its index
 * in SOURCE_TYPES, id), every project those entries name, and when it was issued.
 */
interface ReviewTokenValue {
  e: [number, string][];
  p: string[];
  at: number;
}

const isReviewToken = (v: unknown): v is ReviewTokenValue => {
  if (typeof v !== 'object' || v === null) return false;
  const t = v as Record<string, unknown>;
  return (
    Array.isArray(t.e) &&
    t.e.length > 0 &&
    t.e.length <= 100 &&
    t.e.every(
      (x) =>
        Array.isArray(x) &&
        x.length === 2 &&
        Number.isInteger(x[0]) &&
        SOURCE_TYPES[x[0] as number] !== undefined &&
        typeof x[1] === 'string' &&
        UUID.test(x[1]),
    ) &&
    Array.isArray(t.p) &&
    t.p.length > 0 &&
    t.p.every((x) => typeof x === 'string' && UUID.test(x)) &&
    typeof t.at === 'number' &&
    Number.isFinite(t.at)
  );
};
const invalidToken = () =>
  new DomainError('invalid_cursor', 'The review token is invalid or belongs to another page.');
/** Sorted, lower-cased, de-duplicated project filter, or null for every project. */
const filterOf = (project: string | string[] | undefined) =>
  project === undefined
    ? null
    : [...new Set([project].flat().map((id) => id.toLowerCase()))].sort();
/**
 * The scope a review token is sealed under: the reader, tenant, company, window start (as an
 * instant) and project filter of the page, so it cannot be replayed by another reader, under
 * another company, or for another window or filter.
 */
const reviewScope = (
  scope: TenantScope,
  companyId: string,
  since: string,
  wanted: string[] | null,
  until: string | undefined,
) =>
  `change-review:${scope.tenantId}:${scope.userId}:${companyId.toLowerCase()}:${new Date(since).toISOString()}:${wanted?.join(',') ?? '*'}${untilKey(until)}`;
/**
 * ADR-0140: a requested period end as it binds cursors and review tokens (empty for a window
 * that ends now, so those keep their earlier form). Compared as text: the end a page was read
 * with is the end its cursor and token accept.
 */
const untilKey = (until: string | undefined) => (until === undefined ? '' : `:until=${until}`);

interface Row {
  reviewed_at: Date | null;
  source_type: SourceType;
  id: string;
  at: Date;
  cursor_ts: string;
  kind: Item['kind'];
  actor_type: Item['actorType'];
  actor_id: string;
  project_id: string;
  counterpart_project_id: string | null;
  task_id: string | null;
  task_title: string | null;
  task_state: TaskState | null;
  subject_type: Item['subject']['type'];
  subject_id: string;
  subject_title: string;
  d: Record<string, unknown>;
}

/**
 * Company "Changes since" (ADR-0110): what happened across the company's projects in a window
 * the reader chose, oldest first. Read from the same records as the project timeline, scoped to
 * the projects of this company the caller can see (optionally a chosen subset):
 *
 * - task transitions (who moved a task, from what to what, why);
 * - run state events: a person queueing a run, and the run's one terminal event with its
 *   recorded outcome — distinct from a person's acceptance of the task, which is a transition;
 * - pull requests opened, their observed CI check evidence, and the state changes GitHub
 *   reported (closed, reopened, merged; ADR-0116), by whoever caused the read;
 * - verified GitHub deliveries reporting a pull request closed or reopened (ADR-0121), as
 *   reports next to the last refreshed state, never as the state;
 * - design reviews of the projects' briefs;
 * - capability decisions on requests one of the projects makes or serves (once, even when both
 *   projects are in view);
 * - requirement decisions (ADR-0126): a person agreeing, replacing (one entry naming the
 *   successor) or dropping a requirement, from the immutable decision record, and carrying
 *   tasks forward to a successor (ADR-0121), from the carry-forward record;
 * - follow-up creations (ADR-0131): a person creating a fresh task on an agreed successor for
 *   started work of the replaced predecessor, from the immutable follow-up record, grouped under
 *   the new task and naming the task it follows. Task creation only: acceptance and cited
 *   evidence stay with the original task;
 * - plan-review exchanges (ADR-0158): a handoff that asked a question ("Review requested"), from
 *   its immutable assignment, and the answer with the return it committed ("Answered and
 *   returned"), from the immutable answer, as one entry. Participants and versions only: the
 *   question and answer text stay on the draft page.
 * - task review question handoffs (ADR-0188), each from the question's own record: asked (or, for
 *   a successor, "asked someone else instead", one entry for the withdrawal and the new question
 *   committed together), answered and returned to the reviewer. Who handed the decision to whom
 *   and in which review only: the question, answer and return reason stay on the task.
 *
 * The first page fixes the window's upper bound; every later page of that session reads the
 * same `(since, until]` and continues after the last `(at, source type, id)` it returned, so a
 * change recorded meanwhile neither shifts nor duplicates entries. Reading stores nothing; a
 * reader may mark the entries of a page reviewed (ADR-0135), per entry, and ask for only the
 * entries they have not marked.
 */
@Injectable()
export class ChangesService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async company(
    scope: TenantScope,
    companyId: string,
    cursors: CursorCodec,
    q: Query,
  ): Promise<z.infer<typeof ChangesPage>> {
    const wanted = filterOf(q.project);
    const listScope = `changes:${scope.tenantId}:${companyId}:${q.since}:${wanted?.join(',') ?? '*'}${q.view === 'all' ? '' : `:${q.view}`}${untilKey(q.until)}`;
    let after: Position | undefined;
    if (q.cursor) {
      const v = cursors.open(listScope, q.cursor);
      if (!isPosition(v)) throw invalidCursor();
      after = v;
    }
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      // The window: the session's bound, or on a first page the requested earlier end (ADR-0140)
      // or now (to the millisecond).
      const span = (
        await sql<{ until: string; ok: boolean; early: boolean; future: boolean }>`
          SELECT u::text AS until, ${q.since}::timestamptz < u AS ok,
                 ${q.since}::timestamptz < u - make_interval(days => ${CHANGES_MAX_WINDOW_DAYS}) AS early,
                 ${q.until ?? null}::timestamptz > now() AS future
            FROM (SELECT coalesce(${after?.until ?? null}::timestamptz,
                                  ${q.until ?? null}::timestamptz,
                                  date_trunc('milliseconds', now())) AS u) b`.execute(trx)
      ).rows[0];
      if (!span) throw new Error('the window read returned no row');
      const bound = span.until;
      if (span.future)
        throw new DomainError('validation_failed', 'The period cannot end in the future.', {
          errors: [{ path: 'until', message: 'Choose an end that has already passed.' }],
        });
      if (!span.ok)
        throw new DomainError('validation_failed', 'The window must start before it ends.', {
          errors: [{ path: 'since', message: 'Choose a start in the past.' }],
        });
      if (span.early)
        throw new DomainError(
          'validation_failed',
          `A window may span at most ${CHANGES_MAX_WINDOW_DAYS} days.`,
          {
            errors: [
              { path: 'since', message: `Choose a start within ${CHANGES_MAX_WINDOW_DAYS} days.` },
            ],
          },
        );

      let pq = trx
        .selectFrom('projects')
        .select(['id', 'name'])
        .where('company_id', '=', companyId);
      if (wanted) pq = pq.where('id', 'in', wanted);
      const projects = new Map((await pq.execute()).map((p) => [p.id, p.name]));
      // A filter naming a project that is not one of this company's (or not visible) is unknown.
      if (wanted && wanted.some((id) => !projects.has(id))) throw notFound();
      const window = { since: q.since, until: new Date(bound).toISOString() };
      if (projects.size === 0) return { window, items: [], nextCursor: null, reviewToken: null };

      const c = sql`${companyId}::uuid`;
      const ids = sql.join([...projects.keys()].map((id) => sql`${id}::uuid`));
      const between = (col: string) =>
        sql`${sql.ref(col)} > ${q.since}::timestamptz AND ${sql.ref(col)} <= ${bound}::timestamptz`;
      const conditions = [
        ...(after
          ? [
              sql`(s.at, s.source_type, s.id) > (${after.ts}::timestamptz, ${after.type}, ${after.id}::uuid)`,
            ]
          : []),
        // ADR-0135: the caller's own marks only (row security also limits them to the reader).
        ...(q.view === 'unreviewed' ? [sql`rv.source_id IS NULL`] : []),
      ];
      // ADR-0188: a question's review is the one the task is in now (else its exchange is history).
      const current = sql`(t.state = 'in_review'
        AND task_review_transition(t.tenant_id, t.id) = rq.review_transition_id)`;
      const continued = conditions.length ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``;
      const rows = (
        await sql<Row>`
          SELECT s.*, s.at::text AS cursor_ts, rv.reviewed_at FROM (
            SELECT 'task_transition' AS source_type, x.id, x.created_at AS at,
                   'task_transition' AS kind, x.actor_type, x.actor_id,
                   t.project_id, NULL::uuid AS counterpart_project_id,
                   t.id AS task_id, t.title AS task_title, t.state AS task_state,
                   'task' AS subject_type, t.id AS subject_id, t.title AS subject_title,
                   jsonb_build_object('from', x.from_state, 'to', x.to_state, 'reason', x.reason) AS d
              FROM task_transitions x JOIN tasks t ON t.id = x.task_id
             WHERE x.company_id = ${c} AND t.project_id IN (${ids}) AND ${between('x.created_at')}
            UNION ALL
            -- ADR-0193: a terminal event marked as an owner's closure of an unknown outcome is
            -- attributed to the person the same tenant's abandonment record for that run names
            -- (one row per run at most); free text alone never makes it one.
            SELECT 'run_event', e.id, e.created_at,
                   CASE WHEN e.type = 'RUN_QUEUED' THEN 'run_queued' ELSE 'run_outcome' END,
                   CASE WHEN e.type = 'RUN_QUEUED' OR ab.run_id IS NOT NULL THEN 'human'
                        ELSE 'agent' END,
                   CASE WHEN e.type = 'RUN_QUEUED' THEN r.initiated_by
                        WHEN ab.run_id IS NOT NULL THEN ab.decided_by ELSE r.agent_id END,
                   r.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'agent_run', r.id, a.name,
                   jsonb_build_object(
                     'runId', r.id, 'agentName', a.name,
                     'outcome', coalesce(r.outcome, CASE e.type
                       WHEN 'RUN_COMPLETED' THEN 'completed_unverified'
                       WHEN 'RUN_FAILED' THEN 'failed'
                       WHEN 'RUN_CANCELLED' THEN 'cancelled'
                       ELSE 'budget_exhausted' END),
                     'failureReason', r.failure_reason,
                     'closedBy', ab.decided_by, 'closedAt', ab.decided_at)
              FROM run_events e JOIN agent_runs r ON r.id = e.run_id
              JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = r.task_id
              LEFT JOIN run_abandonments ab
                ON ab.tenant_id = e.tenant_id AND ab.run_id = e.run_id
               AND e.type = 'RUN_FAILED' AND e.payload->'abandoned' = 'true'::jsonb
             WHERE e.company_id = ${c} AND r.project_id IN (${ids})
               AND e.type IN ('RUN_QUEUED', 'RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED')
               AND ${between('e.created_at')}
            UNION ALL
            SELECT 'pull_request', pr.id, pr.created_at, 'pull_request_opened', 'agent', r.agent_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'pull_request', pr.id, '#' || pr.number,
                   jsonb_build_object('number', pr.number)
              FROM pull_requests pr JOIN agent_runs r ON r.id = pr.run_id
              JOIN tasks t ON t.id = pr.task_id
             WHERE pr.company_id = ${c} AND t.project_id IN (${ids}) AND ${between('pr.created_at')}
            UNION ALL
            SELECT 'evidence_record', ev.id, ev.observed_at, 'pull_request_checks', 'human', ev.verifier_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'pull_request', pr.id, '#' || pr.number,
                   jsonb_build_object('number', pr.number,
                                      'status', coalesce(ev.summary->>'status', 'observed'))
              FROM evidence_records ev JOIN pull_requests pr ON pr.id = ev.subject_id
              JOIN tasks t ON t.id = pr.task_id
             WHERE ev.subject_type = 'pull_request' AND ev.evidence_type = 'ci_check'
               AND pr.company_id = ${c} AND t.project_id IN (${ids}) AND ${between('ev.observed_at')}
            UNION ALL
            SELECT 'pull_request_state_change', sc.id, sc.created_at, 'pull_request_state',
                   sc.actor_type, sc.actor_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'pull_request', pr.id, '#' || pr.number,
                   jsonb_build_object('number', pr.number, 'from', sc.from_state, 'to', sc.to_state,
                                      'observedAt', sc.observed_at, 'headSha', sc.provider_head_sha,
                                      'mergeCommitSha', sc.provider_merge_commit_sha,
                                      'mergedAt', sc.provider_merged_at,
                                      'mergedBy', sc.provider_merged_by, 'via', sc.via)
              FROM pull_request_state_changes sc JOIN pull_requests pr ON pr.id = sc.pull_request_id
              JOIN tasks t ON t.id = pr.task_id
             WHERE sc.company_id = ${c} AND t.project_id IN (${ids}) AND ${between('sc.created_at')}
            UNION ALL
            -- ADR-0121: a delivery is associated with an observation only when the first state
            -- change read after it arrived reached the reported state and no other report of the
            -- pull request arrived before that read started.
            SELECT 'pull_request_webhook_event', we.id, we.received_at, 'pull_request_reported',
                   'service', we.connection_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'pull_request', pr.id, '#' || pr.number,
                   jsonb_build_object('number', we.number, 'action', we.action,
                                      'merged', we.reported_merged, 'sender', we.sender_login,
                                      'receivedAt', we.received_at, 'reportedAt', we.reported_at,
                                      'deliveryId', we.delivery_id, 'refreshedState', pr.state,
                                      'refreshedAt', pr.observed_at,
                                      'confirmedId', cf.id, 'confirmedAt', cf.observed_at)
              FROM pull_request_webhook_events we JOIN pull_requests pr ON pr.id = we.pull_request_id
              JOIN tasks t ON t.id = pr.task_id
              LEFT JOIN LATERAL (
                SELECT sc.id, sc.observed_at, sc.to_state FROM pull_request_state_changes sc
                 WHERE sc.pull_request_id = we.pull_request_id AND sc.observed_at >= we.received_at
                 ORDER BY sc.observed_at, sc.created_at, sc.id LIMIT 1) nx ON true
              LEFT JOIN LATERAL (
                SELECT nx.id, nx.observed_at
                 WHERE nx.to_state = CASE WHEN we.action = 'reopened' THEN 'open'
                                          WHEN we.reported_merged THEN 'merged' ELSE 'closed' END
                   AND NOT EXISTS (
                     SELECT 1 FROM pull_request_webhook_events o
                      WHERE o.pull_request_id = we.pull_request_id AND o.id <> we.id
                        AND o.received_at >= we.received_at AND o.received_at <= nx.observed_at)) cf
                ON true
             WHERE we.company_id = ${c} AND t.project_id IN (${ids}) AND ${between('we.received_at')}
            UNION ALL
            SELECT 'design_review', dr.id, dr.created_at, 'design_review', 'human', dr.reviewer_id,
                   b.project_id, NULL::uuid,
                   NULL::uuid, NULL, NULL,
                   'design_brief', b.id, b.title,
                   jsonb_build_object('decision', dr.decision, 'conceptTitle', dc.title)
              FROM design_reviews dr JOIN design_briefs b ON b.id = dr.brief_id
              JOIN design_concepts dc ON dc.id = dr.concept_id
             WHERE dr.company_id = ${c} AND b.project_id IN (${ids}) AND ${between('dr.created_at')}
            UNION ALL
            SELECT 'capability_decision', dd.id, dd.created_at, 'capability_decision', 'human', dd.actor_id,
                   cr.requester_project_id,
                   CASE WHEN cr.provider_project_id <> cr.requester_project_id
                        THEN cr.provider_project_id END,
                   NULL::uuid, NULL, NULL,
                   'capability_request', cr.id, cr.title,
                   jsonb_build_object('decision', dd.kind, 'from', dd.from_state, 'to', dd.to_state,
                                      'reason', dd.reason)
              FROM capability_decisions dd JOIN capability_requests cr ON cr.id = dd.request_id
             WHERE dd.company_id = ${c}
               AND (cr.requester_project_id IN (${ids}) OR cr.provider_project_id IN (${ids}))
               AND ${between('dd.created_at')}
            UNION ALL
            -- ADR-0126: as recorded by the person, at the versions they saw.
            SELECT 'requirement_decision', rd.id, rd.created_at, 'requirement_' || rd.kind,
                   'human', rd.actor_id,
                   rd.project_id, NULL::uuid,
                   NULL::uuid, NULL, NULL,
                   'requirement', r.id, r.statement,
                   jsonb_build_object('key', r.key, 'fromVersion', rd.from_version,
                                      'toVersion', rd.to_version, 'reason', rd.reason,
                                      'successorId', sr.id, 'successorKey', sr.key)
              FROM requirement_decisions rd JOIN requirements r ON r.id = rd.requirement_id
              LEFT JOIN requirements sr ON sr.id = rd.successor_id
             WHERE rd.company_id = ${c} AND rd.project_id IN (${ids}) AND ${between('rd.created_at')}
            UNION ALL
            SELECT 'requirement_carry_forward', cf.id, cf.created_at, 'requirement_tasks_carried',
                   'human', cf.created_by,
                   cf.project_id, NULL::uuid,
                   NULL::uuid, NULL, NULL,
                   'requirement', sr.id, sr.statement,
                   jsonb_build_object(
                     'predecessorId', pr.id, 'predecessorKey', pr.key,
                     'predecessorVersion', cf.predecessor_version,
                     'successorId', sr.id, 'successorKey', sr.key,
                     'successorVersion', cf.successor_version,
                     'tasks', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id, 'title', t.title)
                                                         ORDER BY x.ord), '[]'::jsonb)
                                 FROM unnest(cf.task_ids) WITH ORDINALITY x(id, ord)
                                 JOIN tasks t ON t.id = x.id))
              FROM requirement_carry_forwards cf
              JOIN requirements sr ON sr.id = cf.successor_id
              JOIN requirements pr ON pr.id = cf.predecessor_id
             WHERE cf.company_id = ${c} AND cf.project_id IN (${ids}) AND ${between('cf.created_at')}
            UNION ALL
            -- ADR-0131: titles and keys are current display values, as elsewhere in the feed.
            SELECT 'task_follow_up', fu.id, fu.created_at, 'task_followed_up',
                   'human', fu.created_by,
                   fu.project_id, NULL::uuid,
                   nt.id, nt.title, nt.state,
                   'task', nt.id, nt.title,
                   jsonb_build_object('followsId', ot.id, 'followsTitle', ot.title,
                                      'successorId', sr.id, 'successorKey', sr.key,
                                      'successorVersion', fu.requirement_version,
                                      'predecessorId', pr.id, 'predecessorKey', pr.key)
              FROM task_follow_ups fu
              JOIN tasks nt ON nt.id = fu.task_id
              JOIN tasks ot ON ot.id = fu.predecessor_task_id
              JOIN requirements sr ON sr.id = fu.requirement_id
              JOIN requirements pr ON pr.id = fu.predecessor_requirement_id
             WHERE fu.company_id = ${c} AND fu.project_id IN (${ids}) AND ${between('fu.created_at')}
            UNION ALL
            -- ADR-0158: a handoff that asked a question, from its immutable assignment. The
            -- question text stays on the draft page; only who, whom and the version are read.
            SELECT 'plan_review_question', q.id, q.created_at, 'plan_review_requested',
                   'human', q.assigned_by,
                   d.project_id, NULL::uuid,
                   NULL::uuid, NULL, NULL,
                   'plan_draft', d.id, o.title,
                   jsonb_build_object('objectiveId', o.id, 'objectiveTitle', o.title,
                                      'draftId', d.id, 'assignmentId', q.id,
                                      'askedBy', q.assigned_by, 'askedOf', q.assignee_id,
                                      'draftVersion', q.draft_version)
              FROM plan_review_assignments q
              JOIN plan_drafts d ON d.id = q.draft_id
              JOIN objectives o ON o.id = d.objective_id
             WHERE q.company_id = ${c} AND d.project_id IN (${ids}) AND q.note IS NOT NULL
               AND ${between('q.created_at')}
            UNION ALL
            -- ADR-0158: the answer and the return handoff committed with it, as one entry read
            -- from the immutable answer (the return assignment is never an entry of its own).
            SELECT 'plan_review_answer', x.id, x.created_at, 'plan_review_returned',
                   'human', x.answered_by,
                   d.project_id, NULL::uuid,
                   NULL::uuid, NULL, NULL,
                   'plan_draft', d.id, o.title,
                   jsonb_build_object('objectiveId', o.id, 'objectiveTitle', o.title,
                                      'draftId', d.id, 'assignmentId', q.id,
                                      'answeredBy', x.answered_by, 'returnedTo', r.assignee_id,
                                      'reviewedVersion', x.draft_version,
                                      'askedAtVersion', q.draft_version)
              FROM plan_review_answers x
              JOIN plan_drafts d ON d.id = x.draft_id
              JOIN objectives o ON o.id = d.objective_id
              JOIN plan_review_assignments q
                ON q.tenant_id = x.tenant_id AND q.draft_id = x.draft_id
               AND q.revision = x.question_revision
              JOIN plan_review_assignments r
                ON r.tenant_id = x.tenant_id AND r.draft_id = x.draft_id
               AND r.revision = x.return_revision
             WHERE x.company_id = ${c} AND d.project_id IN (${ids}) AND ${between('x.created_at')}
            UNION ALL
            -- ADR-0188: a task review question as asked; a successor (replaces_question_id) is
            -- the one entry of a redirect (its predecessor's withdrawal is not an entry). Text
            -- columns (question, answer, return_reason) are never read here.
            SELECT 'task_review_question', rq.id, rq.created_at,
                   CASE WHEN rq.replaces_question_id IS NULL THEN 'task_review_asked'
                        ELSE 'task_review_redirected' END,
                   'human', rq.reviewer_user_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'task', t.id, t.title,
                   jsonb_build_object('questionId', rq.id, 'reviewTransitionId', rq.review_transition_id,
                                      'from', rq.reviewer_user_id, 'to', rq.assignee_user_id,
                                      'current', ${current},
                                      'replacesQuestionId', pq.id,
                                      'previousAssignee', pq.assignee_user_id)
              FROM task_review_questions rq JOIN tasks t ON t.id = rq.task_id
              LEFT JOIN task_review_questions pq
                ON pq.tenant_id = rq.tenant_id AND pq.id = rq.replaces_question_id
             WHERE rq.company_id = ${c} AND t.project_id IN (${ids}) AND ${between('rq.created_at')}
            UNION ALL
            -- ADR-0188: the answer hands the decision back to the reviewer (recorded once).
            SELECT 'task_review_answer', rq.id, rq.answered_at, 'task_review_answered',
                   'human', rq.assignee_user_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'task', t.id, t.title,
                   jsonb_build_object('questionId', rq.id, 'reviewTransitionId', rq.review_transition_id,
                                      'from', rq.assignee_user_id, 'to', rq.reviewer_user_id,
                                      'current', ${current})
              FROM task_review_questions rq JOIN tasks t ON t.id = rq.task_id
             WHERE rq.company_id = ${c} AND t.project_id IN (${ids}) AND rq.answered_at IS NOT NULL
               AND ${between('rq.answered_at')}
            UNION ALL
            -- ADR-0188: the teammate returned it to the reviewer (recorded once, never cleared).
            SELECT 'task_review_return', rq.id, rq.returned_at, 'task_review_returned',
                   'human', rq.assignee_user_id,
                   t.project_id, NULL::uuid,
                   t.id, t.title, t.state,
                   'task', t.id, t.title,
                   jsonb_build_object('questionId', rq.id, 'reviewTransitionId', rq.review_transition_id,
                                      'from', rq.assignee_user_id, 'to', rq.reviewer_user_id,
                                      'current', ${current})
              FROM task_review_questions rq JOIN tasks t ON t.id = rq.task_id
             WHERE rq.company_id = ${c} AND t.project_id IN (${ids}) AND rq.returned_at IS NOT NULL
               AND ${between('rq.returned_at')}
          ) s
          LEFT JOIN change_reviews rv
            ON rv.tenant_id = ${scope.tenantId}::uuid AND rv.company_id = ${c}
           AND rv.user_id = ${scope.userId}::uuid
           AND rv.source_type = s.source_type AND rv.source_id = s.id
          ${continued}
          ORDER BY s.at, s.source_type, s.id
          LIMIT ${q.limit + 1}`.execute(trx)
      ).rows;

      // A capability decision may name a project outside the filter (the other side).
      const missing = new Set<string>();
      for (const r of rows)
        for (const id of [r.project_id, r.counterpart_project_id])
          if (id && !projects.has(id)) missing.add(id);
      if (missing.size)
        for (const p of await trx
          .selectFrom('projects')
          .select(['id', 'name'])
          .where('id', 'in', [...missing])
          .execute())
          projects.set(p.id, p.name);
      const ref = (id: string) => ({ id, name: projects.get(id) ?? 'Project' });

      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      return {
        window,
        items: page.map((r) => ({
          source: { type: r.source_type, id: r.id },
          kind: r.kind,
          at: new Date(r.at).toISOString(),
          actorType: r.actor_type,
          actorId: r.actor_id,
          project: ref(r.project_id),
          counterpartProject: r.counterpart_project_id ? ref(r.counterpart_project_id) : null,
          task:
            r.task_id && r.task_title !== null && r.task_state
              ? { id: r.task_id, title: r.task_title, state: r.task_state }
              : null,
          subject: { type: r.subject_type, id: r.subject_id, title: r.subject_title },
          detail: detail(r),
          reviewedAt: r.reviewed_at ? new Date(r.reviewed_at).toISOString() : null,
        })),
        nextCursor:
          rows.length > q.limit && last
            ? cursors.seal(listScope, {
                until: bound,
                ts: last.cursor_ts,
                type: last.source_type,
                id: last.id,
              } satisfies Position)
            : null,
        reviewToken: page.length
          ? cursors.seal(reviewScope(scope, companyId, q.since, wanted, q.until), {
              e: page.map((r) => [SOURCE_TYPES.indexOf(r.source_type), r.id]),
              p: [
                ...new Set(
                  page.flatMap((r) =>
                    r.counterpart_project_id
                      ? [r.project_id, r.counterpart_project_id]
                      : [r.project_id],
                  ),
                ),
              ],
              at: Date.now(),
            } satisfies ReviewTokenValue)
          : null,
      };
    });
  }

  /**
   * ADR-0135: mark the entries one page returned as reviewed by the caller. Only the entries the
   * sealed token names (never a range or a time), only when the token was issued to this reader
   * for this company, window start and filter, and only while the caller can still read every
   * project those entries belong to. Marking an entry again changes nothing.
   */
  async review(
    scope: TenantScope,
    companyId: string,
    cursors: CursorCodec,
    body: ReviewBody,
  ): Promise<z.infer<typeof ChangeReviewResult>> {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      // The company first, so a reader outside it learns nothing from the token check.
      const wanted = filterOf(body.project);
      const v = cursors.open(
        reviewScope(scope, companyId, body.since, wanted, body.until),
        body.token,
      );
      if (!isReviewToken(v)) throw invalidToken();
      if (
        Date.now() - v.at > CHANGE_REVIEW_TOKEN_TTL_HOURS * 3_600_000 ||
        v.at > Date.now() + 60_000
      )
        throw new DomainError(
          'invalid_cursor',
          'This page is too old to mark reviewed. Reload it and try again.',
        );
      // Current read authorization: every project the entries name is still one of this
      // company's projects the caller can see.
      const visible = await trx
        .selectFrom('projects')
        .select('id')
        .where('company_id', '=', companyId)
        .where('id', 'in', v.p)
        .execute();
      if (visible.length !== new Set(v.p).size) throw notFound();
      const rows = [...new Map(v.e.map(([t, id]) => [`${t}:${id}`, [t, id] as const])).values()];
      const inserted = await trx
        .insertInto('change_reviews')
        .values(
          rows.map(([t, id]) => ({
            tenant_id: scope.tenantId,
            company_id: companyId,
            user_id: scope.userId,
            source_type: SOURCE_TYPES[t] as SourceType,
            source_id: id,
          })),
        )
        .onConflict((oc) => oc.doNothing())
        .returning('source_id')
        .execute();
      return { marked: inserted.length, alreadyReviewed: rows.length - inserted.length };
    });
  }
}

const str = (v: unknown) => (typeof v === 'string' ? v : String(v ?? ''));
/** A jsonb timestamp (PostgreSQL text form) as ISO 8601, or null. */
const iso = (v: unknown) =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
type PrState = 'open' | 'closed' | 'merged';

function detail(r: Row): Item['detail'] {
  const d = r.d;
  switch (r.kind) {
    case 'task_transition':
      return {
        kind: r.kind,
        from: d.from as TaskState,
        to: d.to as TaskState,
        reason: str(d.reason),
      };
    case 'run_queued':
      return { kind: r.kind, runId: str(d.runId), agentName: str(d.agentName) };
    case 'run_outcome':
      return {
        kind: r.kind,
        runId: str(d.runId),
        agentName: str(d.agentName),
        outcome: d.outcome as RunOutcome,
        failureReason: typeof d.failureReason === 'string' ? d.failureReason : null,
        closedBy:
          typeof d.closedBy === 'string' && iso(d.closedAt)
            ? {
                userId: d.closedBy,
                decidedAt: iso(d.closedAt) as string,
                remoteOutcome: 'unknown' as const,
              }
            : null,
      };
    case 'pull_request_opened':
      return { kind: r.kind, number: Number(d.number) };
    case 'pull_request_checks':
      return { kind: r.kind, number: Number(d.number), status: str(d.status) };
    case 'pull_request_state':
      return {
        kind: r.kind,
        number: Number(d.number),
        from: d.from as PrState,
        to: d.to as PrState,
        observedAt: iso(d.observedAt) ?? new Date(r.at).toISOString(),
        headSha: str(d.headSha),
        mergeCommitSha: typeof d.mergeCommitSha === 'string' ? d.mergeCommitSha : null,
        mergedAt: iso(d.mergedAt),
        mergedBy: typeof d.mergedBy === 'string' ? d.mergedBy : null,
        via: d.via === 'approved_merge' ? 'approved_merge' : 'refresh',
      };
    case 'pull_request_reported':
      return {
        kind: r.kind,
        number: Number(d.number),
        action: d.action === 'reopened' ? 'reopened' : 'closed',
        merged: typeof d.merged === 'boolean' ? d.merged : null,
        sender: typeof d.sender === 'string' ? d.sender : null,
        receivedAt: iso(d.receivedAt) ?? new Date(r.at).toISOString(),
        reportedAt: iso(d.reportedAt),
        deliveryId: str(d.deliveryId),
        refreshedState: d.refreshedState as PrState,
        refreshedAt: iso(d.refreshedAt) ?? new Date(r.at).toISOString(),
        confirmedBy:
          typeof d.confirmedId === 'string' && iso(d.confirmedAt)
            ? { changeId: d.confirmedId, observedAt: iso(d.confirmedAt) as string }
            : null,
      };
    case 'design_review':
      return { kind: r.kind, decision: str(d.decision), conceptTitle: str(d.conceptTitle) };
    case 'capability_decision':
      return {
        kind: r.kind,
        decision: str(d.decision),
        from: str(d.from),
        to: str(d.to),
        reason: str(d.reason),
      };
    case 'requirement_agreed':
      return {
        kind: r.kind,
        key: str(d.key),
        fromVersion: ver(d.fromVersion),
        toVersion: Number(d.toVersion),
      };
    case 'requirement_replaced':
      return {
        kind: r.kind,
        key: str(d.key),
        successor: { id: str(d.successorId), key: str(d.successorKey) },
        reason: typeof d.reason === 'string' ? d.reason : null,
        fromVersion: ver(d.fromVersion),
        toVersion: Number(d.toVersion),
      };
    case 'requirement_dropped':
      return {
        kind: r.kind,
        key: str(d.key),
        reason: typeof d.reason === 'string' ? d.reason : null,
        fromVersion: ver(d.fromVersion),
        toVersion: Number(d.toVersion),
      };
    case 'requirement_tasks_carried':
      return {
        kind: r.kind,
        predecessor: {
          id: str(d.predecessorId),
          key: str(d.predecessorKey),
          version: Number(d.predecessorVersion),
        },
        successor: {
          id: str(d.successorId),
          key: str(d.successorKey),
          version: Number(d.successorVersion),
        },
        tasks: Array.isArray(d.tasks)
          ? (d.tasks as { id: unknown; title: unknown }[]).map((t) => ({
              id: str(t.id),
              title: str(t.title),
            }))
          : [],
      };
    case 'task_followed_up':
      return {
        kind: r.kind,
        follows: { id: str(d.followsId), title: str(d.followsTitle) },
        successor: {
          id: str(d.successorId),
          key: str(d.successorKey),
          version: Number(d.successorVersion),
        },
        predecessor: { id: str(d.predecessorId), key: str(d.predecessorKey) },
      };
    case 'plan_review_requested':
      return {
        kind: r.kind,
        objective: { id: str(d.objectiveId), name: str(d.objectiveTitle) },
        draftId: str(d.draftId),
        assignmentId: str(d.assignmentId),
        askedBy: str(d.askedBy),
        askedOf: str(d.askedOf),
        draftVersion: Number(d.draftVersion),
      };
    case 'plan_review_returned':
      return {
        kind: r.kind,
        objective: { id: str(d.objectiveId), name: str(d.objectiveTitle) },
        draftId: str(d.draftId),
        assignmentId: str(d.assignmentId),
        answeredBy: str(d.answeredBy),
        returnedTo: str(d.returnedTo),
        reviewedVersion: Number(d.reviewedVersion),
        askedAtVersion: Number(d.askedAtVersion),
      };
    case 'task_review_asked':
    case 'task_review_answered':
    case 'task_review_returned':
      return { kind: r.kind, ...handoff(d) };
    case 'task_review_redirected':
      return {
        kind: r.kind,
        ...handoff(d),
        replacesQuestionId: str(d.replacesQuestionId),
        previousAssignee: str(d.previousAssignee),
      };
  }
}
/** ADR-0188: what every task review question handoff names. */
const handoff = (d: Record<string, unknown>) => ({
  questionId: str(d.questionId),
  reviewTransitionId: str(d.reviewTransitionId),
  from: str(d.from),
  to: str(d.to),
  current: d.current === true,
});
const ver = (v: unknown) => (typeof v === 'number' && v > 0 ? v : null);
