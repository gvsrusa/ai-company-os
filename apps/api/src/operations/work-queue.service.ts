import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type {
  ApprovalItem,
  WorkQueueActor,
  WorkQueueItem,
  WorkQueuePage,
  WorkQueueQuery,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import type { Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { reviewBasis } from '../common/review-authority.js';
import { OperationsService } from './operations.service.js';

type Item = z.infer<typeof WorkQueueItem>;
type Actor = z.infer<typeof WorkQueueActor>;
type Approval = z.infer<typeof ApprovalItem>;
type Query = z.infer<typeof WorkQueueQuery>;
const iso = (d: Date) => d.toISOString();
const you: Actor = { type: 'you' };
const role = (r: 'owner' | 'admin' | 'member'): Actor => ({ type: 'role', role: r });

/**
 * One work queue across the tenant's companies (ADR-0051): what the caller can act on now.
 *
 * - Approvals: approval-center items the caller can decide (`canDecide`, the same rule as the
 *   approval center, including gated-action policy and separation of duties).
 * - Task reviews: tasks in review the caller may accept under the one review rule (ADR-0061,
 *   `reviewBasis`): the named reviewer; otherwise any member with `task.review` except the
 *   task's creator, who is offered it only while nobody else could review it (WORK-002). The
 *   approval center's task_review items are replaced by these, so a review appears once.
 * - Failed runs and blocked tasks: the person who started the failed run (or created the task),
 *   or who blocked the task, decides whether to retry or unblock it; they need `task.review`.
 *
 * Nothing is stored: every item is read from the authoritative records on each call.
 */
@Injectable()
export class WorkQueueService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(OperationsService) private readonly ops: OperationsService,
  ) {}

  async list(
    scope: TenantScope,
    callerRole: Role,
    cursors: CursorCodec,
    q: Query,
  ): Promise<z.infer<typeof WorkQueuePage>> {
    const listScope = `work-queue:${scope.tenantId}:${scope.userId}:${q.company ?? ''}:${q.project ?? ''}:${q.kind ?? ''}`;
    const after = q.cursor ? cursors.decode(listScope, q.cursor) : undefined;
    const wantApprovals = !q.kind || q.kind === 'approval';
    const approvals = wantApprovals
      ? (await this.ops.approvals(scope, callerRole)).filter(
          (a) => a.canDecide && a.kind !== 'task_review',
        )
      : [];
    const items = await withTenantTx(this.db, scope, async (trx) => {
      const out = new Map<string, Item>();
      const companies = new Map(
        (await trx.selectFrom('companies').select(['id', 'name']).execute()).map((c) => [
          c.id,
          c.name,
        ]),
      );
      const projects = new Map(
        (await trx.selectFrom('projects').select(['id', 'name']).execute()).map((p) => [
          p.id,
          p.name,
        ]),
      );
      const project = (id: string | null) => {
        const name = id ? projects.get(id) : undefined;
        return id && name !== undefined ? { id, name } : null;
      };
      const add = (
        it: Omit<Item, 'company' | 'project'>,
        companyId: string,
        projectId: string | null,
      ) => {
        const name = companies.get(companyId);
        if (name === undefined) return;
        const key = `${it.record.type}:${it.record.id}`;
        if (!out.has(key))
          out.set(key, { ...it, company: { id: companyId, name }, project: project(projectId) });
      };

      // ---- approvals the caller can decide
      if (approvals.length) {
        const appIds = [
          ...new Set(approvals.map((a) => a.subject.applicationId).filter((x) => x !== null)),
        ];
        const owning = new Map(
          appIds.length
            ? (
                await trx
                  .selectFrom('applications')
                  .select(['id', 'owning_project_id'])
                  .where('id', 'in', appIds)
                  .execute()
              ).map((a) => [a.id, a.owning_project_id])
            : [],
        );
        const gatedIds = approvals.filter((a) => a.kind === 'gated_action').map((a) => a.id);
        const gated = new Map(
          gatedIds.length
            ? (
                await trx
                  .selectFrom('approval_requests as a')
                  .leftJoin('agent_runs as r', 'r.id', 'a.run_id')
                  .select(['a.id', 'a.approver_role', 'r.project_id'])
                  .where('a.id', 'in', gatedIds)
                  .execute()
              ).map((g) => [g.id, g])
            : [],
        );
        for (const a of approvals) {
          const g = gated.get(a.id);
          const projectId =
            a.kind === 'gated_action'
              ? (g?.project_id ?? null)
              : a.subject.applicationId
                ? (owning.get(a.subject.applicationId) ?? null)
                : null;
          add(approvalItem(a, g?.approver_role), a.companyId, projectId);
        }
      }

      if (!can(callerRole, 'task.review')) return [...out.values()];

      // ---- task reviews: whoever the one review rule lets accept them (ADR-0061)
      if (!q.kind || q.kind === 'task_review') {
        const reviews = await trx
          .selectFrom('tasks as t')
          .select([
            't.id',
            't.company_id',
            't.project_id',
            't.title',
            't.updated_at',
            reviewBasis('t', scope.userId).as('basis'),
          ])
          .where('t.state', '=', 'in_review')
          .where(sql<boolean>`${reviewBasis('t', scope.userId)} IS NOT NULL`)
          .execute();
        for (const t of reviews)
          add(
            {
              kind: 'task_review',
              approvalKind: null,
              record: { type: 'task', id: t.id, title: t.title },
              detail:
                t.basis === 'named_reviewer'
                  ? 'Agent work waits for your review; you are the named reviewer.'
                  : t.basis === 'sole_reviewer'
                    ? 'Agent work waits for your review; nobody else here can review it.'
                    : 'Agent work waits for a human review; no reviewer is named.',
              actor: t.basis === 'reviewer' ? role('member') : you,
              runId: null,
              waitingSince: iso(t.updated_at),
              link: { resource: 'task', id: t.id, tab: null },
            },
            t.company_id,
            t.project_id,
          );
      }

      // ---- failed tasks whose last run the caller started (or, without a run, created)
      if (!q.kind || q.kind === 'failed_run') {
        const failed = await trx
          .selectFrom('tasks as t')
          .leftJoin(
            (eb) =>
              eb
                .selectFrom('agent_runs')
                .distinctOn('task_id')
                .select(['task_id', 'id', 'failure_reason', 'ended_at', 'initiated_by'])
                .orderBy('task_id')
                .orderBy('created_at', 'desc')
                .as('r'),
            (join) => join.onRef('r.task_id', '=', 't.id'),
          )
          .select([
            't.id',
            't.company_id',
            't.project_id',
            't.title',
            't.created_by',
            't.updated_at',
            'r.id as run_id',
            'r.failure_reason',
            'r.ended_at',
            'r.initiated_by',
          ])
          .where('t.state', '=', 'failed')
          .execute();
        for (const f of failed) {
          if ((f.initiated_by ?? f.created_by) !== scope.userId) continue;
          add(
            {
              kind: 'failed_run',
              approvalKind: null,
              record: { type: 'task', id: f.id, title: f.title },
              detail: f.failure_reason
                ? `The run you started failed: ${f.failure_reason}. Retry the task or cancel it.`
                : 'The task failed. Retry it (move it to ready) or cancel it.',
              actor: you,
              runId: f.run_id,
              waitingSince: iso(f.ended_at ?? f.updated_at),
              link: { resource: 'task', id: f.id, tab: null },
            },
            f.company_id,
            f.project_id,
          );
        }
      }

      // ---- tasks the caller blocked (or, when an agent blocked it, created)
      if (!q.kind || q.kind === 'blocked_task') {
        const blocked = await trx
          .selectFrom('task_transitions as x')
          .innerJoin('tasks as t', 't.id', 'x.task_id')
          .distinctOn('x.task_id')
          .select([
            't.id',
            't.company_id',
            't.project_id',
            't.title',
            't.created_by',
            'x.reason',
            'x.actor_type',
            'x.actor_id',
            'x.created_at',
          ])
          .where('t.state', '=', 'blocked')
          .where('x.to_state', '=', 'blocked')
          .orderBy('x.task_id')
          .orderBy('x.created_at', 'desc')
          .execute();
        for (const b of blocked) {
          if ((b.actor_type === 'human' ? b.actor_id : b.created_by) !== scope.userId) continue;
          add(
            {
              kind: 'blocked_task',
              approvalKind: null,
              record: { type: 'task', id: b.id, title: b.title },
              detail: `Blocked: ${b.reason}. Resolve the blocker and move the task back to ready.`,
              actor: you,
              runId: null,
              waitingSince: iso(b.created_at),
              link: { resource: 'task', id: b.id, tab: null },
            },
            b.company_id,
            b.project_id,
          );
        }
      }
      return [...out.values()];
    });

    // Oldest waiting first; keyset on (waitingSince, record id).
    const filtered = items
      .filter((i) => !q.company || i.company.id === q.company)
      .filter((i) => !q.project || i.project?.id === q.project)
      .filter((i) => !q.kind || i.kind === q.kind)
      .sort(
        (a, b) =>
          a.waitingSince.localeCompare(b.waitingSince) || a.record.id.localeCompare(b.record.id),
      );
    const rest = after
      ? filtered.filter(
          (i) =>
            i.waitingSince > after.ts || (i.waitingSince === after.ts && i.record.id > after.id),
        )
      : filtered;
    const page = rest.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page,
      nextCursor:
        rest.length > q.limit && last
          ? cursors.encode(listScope, { ts: last.waitingSince, id: last.record.id })
          : null,
    };
  }
}

/** The approval center's item as a queue item; who may act follows the record's own rule. */
function approvalItem(
  a: Approval,
  approverRole: 'owner' | 'admin' | 'member' | undefined,
): Omit<Item, 'company' | 'project'> {
  const base = {
    kind: 'approval' as const,
    approvalKind: a.kind,
    detail: a.detail,
    runId: null,
    waitingSince: a.requestedAt,
  };
  switch (a.kind) {
    case 'change_proposal':
      return {
        ...base,
        record: { type: 'change_proposal', id: a.id, title: a.title },
        actor: role('admin'),
        link: { resource: 'interface', id: a.subject.interfaceId ?? a.id, tab: 'proposals' },
      };
    case 'access_grant':
      return {
        ...base,
        record: { type: 'access_grant', id: a.id, title: a.title },
        actor: role('admin'),
        link: { resource: 'application', id: a.subject.applicationId ?? a.id, tab: 'access' },
      };
    case 'gated_action':
      return {
        ...base,
        record: { type: 'approval_request', id: a.id, title: a.title },
        actor: role(approverRole ?? 'admin'),
        link: { resource: 'approval_request', id: a.id, tab: null },
      };
    default:
      return {
        ...base,
        record: { type: 'capability_request', id: a.id, title: a.title },
        actor: role(a.kind === 'capability_verification' ? 'member' : 'admin'),
        link: { resource: 'capability_request', id: a.id, tab: null },
      };
  }
}
