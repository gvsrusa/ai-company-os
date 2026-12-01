import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { BlockerReason, ProjectDashboard, TimelineItem, TimelinePage } from '@aicos/contracts';
import { DomainError, TERMINAL_TASK_STATES } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { NON_BLOCKING_STATES } from '../runtime/runtime.service.js';
import { reviewBasis } from '../common/review-authority.js';

type In<T extends z.ZodType> = z.infer<T>;
type Reason = In<typeof BlockerReason>;
type Owner = Reason['owner'];
type Dashboard = In<typeof ProjectDashboard>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
/** Capability requests in these states are finished and no longer hold anyone back. */
export const CLOSED_REQUEST_STATES = [
  'verified_closed',
  'rejected',
  'cancelled',
  'expired',
] as const;
const RECENT_RUNS = 20;
/** Run events that change a run's state (the rest are steps inside a run). */
const RUN_STATE_EVENTS = [
  'RUN_QUEUED',
  'RUN_STARTED',
  'RUN_COMPLETED',
  'RUN_FAILED',
  'RUN_CANCELLED',
  'BUDGET_EXHAUSTED',
];

const user = (userId: string): Owner => ({ type: 'user', userId });
const team = (projectId: string, projectName: string): Owner => ({
  type: 'project',
  projectId,
  projectName,
});

/** Who acts next on an open task others wait for, and what they do (WORK-001). */
export function dependencyNext(d: {
  title: string;
  state: string;
  project_id: string;
  project_name: string;
  reviewer_user_id: string | null;
}): { nextAction: string; owner: Owner } {
  const review = d.state === 'in_review';
  return {
    nextAction: review
      ? `Review and accept "${d.title}".`
      : d.state === 'failed'
        ? `Retry or rework "${d.title}", which failed.`
        : `Finish "${d.title}" (${d.state.replace('_', ' ')}).`,
    owner:
      review && d.reviewer_user_id ? user(d.reviewer_user_id) : team(d.project_id, d.project_name),
  };
}

/**
 * Who acts next on an open capability request tasks wait for: consumer or provider team. A
 * provider question is the requester's own to answer (the only person the decision endpoint lets
 * answer it, ADR-0117), so it names them rather than their team.
 */
export function requestNext(r: {
  state: string;
  provider_project_id: string;
  provider_name: string;
  requester_project_id: string;
  requester_name: string;
  requested_by: string;
}): { nextAction: string; owner: Owner } {
  const consumerTurn = ['draft', 'needs_clarification', 'published', 'consumer_integration'];
  return {
    nextAction:
      r.state === 'published' || r.state === 'consumer_integration'
        ? 'Verify the delivered capability.'
        : r.state === 'needs_clarification'
          ? 'The person who asked answers the provider team’s question.'
          : r.state === 'draft'
            ? 'Submit the request.'
            : `The provider team decides and delivers (${r.state.replace(/_/g, ' ')}).`,
    owner:
      r.state === 'needs_clarification'
        ? user(r.requested_by)
        : consumerTurn.includes(r.state)
          ? team(r.requester_project_id, r.requester_name)
          : team(r.provider_project_id, r.provider_name),
  };
}

/**
 * Project read models (WORK-001): the dashboard and the merged timeline. Everything is read from
 * the authoritative records (tasks, dependencies, runs, capability requests, reviews); nothing is
 * estimated or cached.
 */
@Injectable()
export class InsightsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async dashboard(scope: TenantScope, projectId: string): Promise<Dashboard> {
    return withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'name', 'slug', 'status', 'objective_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      const objective = project.objective_id
        ? await trx
            .selectFrom('objectives')
            .select(['id', 'title', 'status'])
            .select(sql<string | null>`target_date::text`.as('target_date'))
            .where('id', '=', project.objective_id)
            .executeTakeFirst()
        : undefined;

      const byState = await trx
        .selectFrom('tasks')
        .select(['state', (eb) => eb.fn.countAll<string>().as('n')])
        .where('project_id', '=', projectId)
        .groupBy('state')
        .execute();

      // ---- blockers: every open task held back by a dependency, a request or a failure
      const deps = await trx
        .selectFrom('task_dependencies as d')
        .innerJoin('tasks as w', 'w.id', 'd.task_id')
        .innerJoin('tasks as u', 'u.id', 'd.depends_on_task_id')
        .innerJoin('projects as up', 'up.id', 'u.project_id')
        .select([
          'w.id as waiting',
          'u.id',
          'u.title',
          'u.state',
          'u.project_id',
          'u.reviewer_user_id',
          'up.name as project_name',
        ])
        .where('w.project_id', '=', projectId)
        .where('w.state', 'not in', TERMINAL_TASK_STATES)
        .where('u.state', 'not in', NON_BLOCKING_STATES)
        .orderBy('d.created_at')
        .execute();
      const requests = await trx
        .selectFrom('capability_request_links as l')
        .innerJoin('capability_requests as r', 'r.id', 'l.request_id')
        .innerJoin('tasks as w', 'w.id', 'l.blocked_task_id')
        .innerJoin('projects as pp', 'pp.id', 'r.provider_project_id')
        .innerJoin('projects as rp', 'rp.id', 'r.requester_project_id')
        .select([
          'l.blocked_task_id as waiting',
          'r.id',
          'r.title',
          'r.state',
          'r.provider_task_id',
          'r.provider_project_id',
          'r.requester_project_id',
          'r.requested_by',
          'pp.name as provider_name',
          'rp.name as requester_name',
        ])
        .where('w.project_id', '=', projectId)
        .where('w.state', 'not in', TERMINAL_TASK_STATES)
        .where('r.state', 'not in', CLOSED_REQUEST_STATES)
        .orderBy('l.created_at')
        .execute();
      const failedRuns = await trx
        .selectFrom('tasks as t')
        .leftJoin(
          (eb) =>
            eb
              .selectFrom('agent_runs')
              .distinctOn('task_id')
              .select(['task_id', 'id', 'outcome', 'failure_reason', 'ended_at', 'initiated_by'])
              .where('project_id', '=', projectId)
              .orderBy('task_id')
              .orderBy('created_at', 'desc')
              .as('r'),
          (join) => join.onRef('r.task_id', '=', 't.id'),
        )
        .select([
          't.id as waiting',
          't.created_by',
          'r.id',
          'r.outcome',
          'r.failure_reason',
          'r.ended_at',
          'r.initiated_by',
        ])
        .where('t.project_id', '=', projectId)
        .where('t.state', '=', 'failed')
        .execute();
      const manual = await trx
        .selectFrom('task_transitions as x')
        .innerJoin('tasks as t', 't.id', 'x.task_id')
        .distinctOn('x.task_id')
        .select([
          'x.task_id as waiting',
          'x.reason',
          'x.actor_type',
          'x.actor_id',
          'x.created_at',
          't.created_by',
        ])
        .where('t.project_id', '=', projectId)
        .where('t.state', '=', 'blocked')
        .where('x.to_state', '=', 'blocked')
        .orderBy('x.task_id')
        .orderBy('x.created_at', 'desc')
        .execute();

      const reasons = new Map<string, Reason[]>();
      const add = (task: string, r: Reason) => reasons.set(task, [...(reasons.get(task) ?? []), r]);
      // An edge owned by an open capability request is explained by that request.
      const managed = new Set(requests.map((r) => `${r.waiting}>${r.provider_task_id}`));
      for (const d of deps) {
        if (managed.has(`${d.waiting}>${d.id}`)) continue;
        add(d.waiting, {
          kind: 'dependency',
          task: { id: d.id, title: d.title, state: d.state, projectId: d.project_id },
          ...dependencyNext(d),
        });
      }
      for (const r of requests)
        add(r.waiting, {
          kind: 'capability_request',
          request: { id: r.id, title: r.title, state: r.state },
          ...requestNext(r),
        });
      for (const f of failedRuns)
        add(f.waiting, {
          kind: 'failed_run',
          run: f.id
            ? {
                id: f.id,
                outcome: f.outcome,
                failureReason: f.failure_reason,
                endedAt: isoOrNull(f.ended_at),
              }
            : null,
          nextAction: 'Retry the task (move it to ready) or cancel it.',
          owner: user(f.initiated_by ?? f.created_by),
        });
      for (const m of manual)
        if (!reasons.has(m.waiting))
          add(m.waiting, {
            kind: 'manual',
            reason: m.reason,
            since: iso(m.created_at),
            nextAction: 'Resolve the blocker and move the task back to ready.',
            owner: user(m.actor_type === 'human' ? m.actor_id : m.created_by),
          });
      const blockedTasks = reasons.size
        ? await trx
            .selectFrom('tasks')
            .select(['id', 'title', 'state'])
            .where('id', 'in', [...reasons.keys()])
            .orderBy('created_at')
            .orderBy('id')
            .execute()
        : [];

      // ---- capability requests on either side of this project
      const open = await trx
        .selectFrom('capability_requests as r')
        .innerJoin('projects as pp', 'pp.id', 'r.provider_project_id')
        .innerJoin('projects as rp', 'rp.id', 'r.requester_project_id')
        .select([
          'r.id',
          'r.title',
          'r.state',
          'r.priority',
          'r.updated_at',
          'r.provider_project_id',
          'r.requester_project_id',
          'pp.name as provider_name',
          'rp.name as requester_name',
        ])
        .where((eb) =>
          eb.or([
            eb('r.requester_project_id', '=', projectId),
            eb('r.provider_project_id', '=', projectId),
          ]),
        )
        .where('r.state', 'not in', CLOSED_REQUEST_STATES)
        .orderBy('r.priority')
        .orderBy('r.created_at')
        .execute();
      const side = (asConsumer: boolean) =>
        open
          .filter((r) =>
            asConsumer ? r.requester_project_id === projectId : r.provider_project_id === projectId,
          )
          .map((r) => ({
            id: r.id,
            title: r.title,
            state: r.state,
            priority: r.priority,
            counterpartProjectId: asConsumer ? r.provider_project_id : r.requester_project_id,
            counterpartProjectName: asConsumer ? r.provider_name : r.requester_name,
            updatedAt: iso(r.updated_at),
          }));

      // ---- runs
      const recent = await trx
        .selectFrom('agent_runs as r')
        .innerJoin('agents as a', 'a.id', 'r.agent_id')
        .innerJoin('tasks as t', 't.id', 'r.task_id')
        .select([
          'r.id',
          'r.task_id',
          't.title',
          'r.agent_id',
          'a.name',
          'r.state',
          'r.outcome',
          'r.usage',
          'r.failure_reason',
          'r.created_at',
          'r.ended_at',
        ])
        .where('r.project_id', '=', projectId)
        .orderBy('r.created_at', 'desc')
        .orderBy('r.id', 'desc')
        .limit(RECENT_RUNS)
        .execute();
      const totals = await trx
        .selectFrom('agent_runs')
        .select([
          sql<number>`count(*)::int`.as('runs'),
          sql<number>`coalesce(sum((usage->>'steps')::bigint), 0)::bigint`.as('steps'),
          sql<number>`coalesce(sum((usage->>'toolCalls')::bigint), 0)::bigint`.as('tool_calls'),
          sql<number>`coalesce(sum((usage->>'promptTokens')::bigint), 0)::bigint`.as('prompt'),
          sql<number>`coalesce(sum((usage->>'completionTokens')::bigint), 0)::bigint`.as(
            'completion',
          ),
          sql<number>`coalesce(sum((usage->>'costMicros')::bigint), 0)::bigint`.as('cost'),
        ])
        .where('project_id', '=', projectId)
        .executeTakeFirstOrThrow();

      // ---- pending human reviews: agent work in review, design briefs with concepts to judge
      const taskReviews = await trx
        .selectFrom('tasks as t')
        .select([
          't.id',
          't.title',
          't.reviewer_user_id',
          't.created_by',
          't.updated_at',
          reviewBasis('t', scope.userId).as('basis'),
        ])
        .where('t.project_id', '=', projectId)
        .where('t.state', '=', 'in_review')
        .orderBy('t.updated_at')
        .execute();
      const briefReviews = await trx
        .selectFrom('design_briefs as b')
        .innerJoin('design_concepts as c', 'c.brief_id', 'b.id')
        .select(['b.id', 'b.title', 'b.created_by', (eb) => eb.fn.max('c.created_at').as('since')])
        .where('b.project_id', '=', projectId)
        .where('b.status', '=', 'exploring')
        // Only concepts nobody has reviewed yet are waiting for a decision.
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('design_reviews as dr')
                .select('dr.id')
                .whereRef('dr.concept_id', '=', 'c.id'),
            ),
          ),
        )
        .groupBy(['b.id', 'b.title', 'b.created_by'])
        .execute();
      const pendingReviews = [
        ...taskReviews.map((x) => ({
          kind: 'task' as const,
          id: x.id,
          title: x.title,
          reviewerUserId: x.reviewer_user_id,
          createdBy: x.created_by,
          canReview: x.basis !== null,
          since: iso(x.updated_at),
        })),
        ...briefReviews.map((x) => ({
          kind: 'design_brief' as const,
          id: x.id,
          title: x.title,
          reviewerUserId: null,
          createdBy: x.created_by,
          canReview: x.created_by !== scope.userId,
          since: iso(new Date(x.since)),
        })),
      ].sort((a, b) => a.since.localeCompare(b.since));

      return {
        project: { id: project.id, name: project.name, slug: project.slug, status: project.status },
        objective: objective
          ? {
              id: objective.id,
              title: objective.title,
              status: objective.status,
              targetDate: objective.target_date,
            }
          : null,
        counts: {
          tasksByState: Object.fromEntries(byState.map((c) => [c.state, Number(c.n)])),
          // Tasks in state `blocked`. The blockers list also shows open work that waits.
          blocked: Number(byState.find((c) => c.state === 'blocked')?.n ?? 0),
          openCapabilityRequests: open.length,
          pendingReviews: pendingReviews.length,
          runs: totals.runs,
        },
        usage: {
          steps: Number(totals.steps),
          toolCalls: Number(totals.tool_calls),
          promptTokens: Number(totals.prompt),
          completionTokens: Number(totals.completion),
          costMicros: Number(totals.cost),
        },
        blockers: blockedTasks.map((t) => ({ task: t, reasons: reasons.get(t.id) ?? [] })),
        capabilityRequests: { asConsumer: side(true), asProvider: side(false) },
        recentRuns: recent.map((r) => ({
          id: r.id,
          taskId: r.task_id,
          taskTitle: r.title,
          agentId: r.agent_id,
          agentName: r.name,
          state: r.state,
          outcome: r.outcome,
          usage: { ...r.usage, costMicros: r.usage.costMicros ?? 0 },
          failureReason: r.failure_reason,
          createdAt: iso(r.created_at),
          endedAt: isoOrNull(r.ended_at),
        })),
        pendingReviews,
      };
    });
  }

  /**
   * One stream of what happened in the project, newest first: task transitions, run state
   * changes, pull requests opened and their observed checks, design reviews and capability
   * decisions (for requests this project made or serves). Keyset-paginated on (at, id).
   */
  async timeline(
    scope: TenantScope,
    projectId: string,
    cursors: CursorCodec,
    limit: number,
    cursor?: string,
  ): Promise<In<typeof TimelinePage>> {
    const listScope = `timeline:${scope.tenantId}:${projectId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', projectId)
          .executeTakeFirst())
      )
        throw notFound();
      const p = sql`${projectId}::uuid`;
      const older = after
        ? sql`WHERE (s.at, s.id) < (${after.ts}::timestamptz, ${after.id}::uuid)`
        : sql``;
      const r = await sql<{
        id: string;
        at: Date;
        cursor_ts: string;
        kind: In<typeof TimelineItem>['kind'];
        actor_type: In<typeof TimelineItem>['actorType'];
        actor_id: string;
        subject_type: In<typeof TimelineItem>['subject']['type'];
        subject_id: string;
        summary: string;
      }>`
        SELECT s.*, s.at::text AS cursor_ts FROM (
          SELECT x.id, x.created_at AS at, 'task_transition' AS kind, x.actor_type, x.actor_id,
                 'task' AS subject_type, t.id AS subject_id,
                 format('"%s": %s → %s. %s', t.title, x.from_state, x.to_state, x.reason) AS summary
            FROM task_transitions x JOIN tasks t ON t.id = x.task_id
           WHERE t.project_id = ${p}
          UNION ALL
          SELECT e.id, e.created_at, 'run_state',
                 CASE WHEN e.type = 'RUN_QUEUED' THEN 'human' ELSE 'agent' END,
                 CASE WHEN e.type = 'RUN_QUEUED' THEN r.initiated_by ELSE r.agent_id END,
                 'agent_run', r.id,
                 format('%s on "%s": %s', a.name, t.title, lower(replace(e.type, '_', ' ')))
            FROM run_events e JOIN agent_runs r ON r.id = e.run_id
            JOIN agents a ON a.id = r.agent_id JOIN tasks t ON t.id = r.task_id
           WHERE r.project_id = ${p} AND e.type IN (${sql.join(RUN_STATE_EVENTS)})
          UNION ALL
          SELECT pr.id, pr.created_at, 'pull_request_opened', 'agent', r.agent_id,
                 'pull_request', pr.id,
                 format('Pull request #%s opened for "%s"', pr.number, t.title)
            FROM pull_requests pr JOIN agent_runs r ON r.id = pr.run_id JOIN tasks t ON t.id = pr.task_id
           WHERE t.project_id = ${p}
          UNION ALL
          SELECT ev.id, ev.observed_at, 'pull_request_checks', 'human', ev.verifier_id,
                 'pull_request', pr.id,
                 format('Checks on pull request #%s: %s', pr.number, coalesce(ev.summary->>'status', 'observed'))
            FROM evidence_records ev JOIN pull_requests pr ON pr.id = ev.subject_id
            JOIN tasks t ON t.id = pr.task_id
           WHERE ev.subject_type = 'pull_request' AND ev.evidence_type = 'ci_check' AND t.project_id = ${p}
          UNION ALL
          SELECT dr.id, dr.created_at, 'design_review', 'human', dr.reviewer_id,
                 'design_brief', b.id,
                 format('%s concept "%s" of "%s"', replace(dr.decision, '_', ' '), c.title, b.title)
            FROM design_reviews dr JOIN design_briefs b ON b.id = dr.brief_id
            JOIN design_concepts c ON c.id = dr.concept_id
           WHERE b.project_id = ${p}
          UNION ALL
          SELECT d.id, d.created_at, 'capability_decision', 'human', d.actor_id,
                 'capability_request', cr.id,
                 format('"%s": %s (%s → %s). %s', cr.title, replace(d.kind, '_', ' '), d.from_state, d.to_state, d.reason)
            FROM capability_decisions d JOIN capability_requests cr ON cr.id = d.request_id
           WHERE cr.requester_project_id = ${p} OR cr.provider_project_id = ${p}
        ) s
        ${older}
        ORDER BY s.at DESC, s.id DESC
        LIMIT ${limit + 1}`.execute(trx);
      return r.rows;
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        id: r.id,
        at: iso(new Date(r.at)),
        kind: r.kind,
        actorType: r.actor_type,
        actorId: r.actor_id,
        subject: { type: r.subject_type, id: r.subject_id },
        summary: r.summary,
      })),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }
}
