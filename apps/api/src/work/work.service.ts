import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  Objective,
  ObjectiveCreate,
  ObjectiveDetail,
  ObjectiveUpdate,
  TaskDependency,
  TaskDependencyCandidatePage,
  TaskDependencyCandidateQuery,
  TaskDependencyCreate,
} from '@aicos/contracts';
import { DomainError, isUuid, TERMINAL_TASK_STATES } from '@aicos/domain';
import {
  isCheckViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type ObjectivesTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { CursorCodec } from '../common/cursor.js';
import { likeEscape } from '../search/ranking.js';
import { assertActiveMember, cycle } from '../common/members.js';
import { RuntimeService } from '../runtime/runtime.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const closedTask = (state: string) =>
  new DomainError('conflict', `The task is ${state}; it no longer waits on anything.`);
const iso = (d: Date) => d.toISOString();
type ObjectiveRow = Omit<Selectable<ObjectivesTable>, 'target_date'> & {
  target_date: string | null;
};

const toObjective = (r: ObjectiveRow): In<typeof Objective> => ({
  id: r.id,
  companyId: r.company_id,
  title: r.title,
  description: r.description,
  ownerUserId: r.owner_user_id,
  status: r.status,
  targetDate: r.target_date,
  createdBy: r.created_by,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

/** Allowed objective status moves; mirrored by the objective_status_guard trigger. */
const OBJECTIVE_MOVES: Record<string, readonly string[]> = {
  proposed: ['active', 'abandoned'],
  active: ['achieved', 'abandoned'],
  achieved: [],
  abandoned: [],
};

/** Objectives and generic task dependencies (PRD ORG-003). */
@Injectable()
export class WorkService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
  ) {}

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload },
    });
  }

  /** Every column, with the `date` read as YYYY-MM-DD text rather than a local-time Date. */
  private objectives(trx: Trx) {
    return trx
      .selectFrom('objectives')
      .select([
        'id',
        'tenant_id',
        'company_id',
        'title',
        'description',
        'owner_user_id',
        'status',
        'version',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .select(sql<string | null>`target_date::text`.as('target_date'));
  }

  // ------------------------------------------------------------------ objectives
  async createObjective(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof ObjectiveCreate>) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
    const owner = input.ownerUserId ?? ctx.scope.userId;
    await assertActiveMember(trx, owner, 'ownerUserId');
    const { id } = await trx
      .insertInto('objectives')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        title: input.title,
        description: input.description,
        owner_user_id: owner,
        target_date: input.targetDate,
        created_by: ctx.scope.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const row = await this.objectives(trx).where('id', '=', id).executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'objective.created',
      'objective',
      id,
      { companyId, title: row.title, ownerUserId: owner, targetDate: row.target_date },
      'ObjectiveCreated',
      { objectiveId: id, companyId },
    );
    return toObjective(row);
  }

  // ponytail: objectives per company are few; unpaginated with a hard cap of 500.
  async listObjectives(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await this.objectives(trx)
        .where('company_id', '=', companyId)
        .orderBy('created_at')
        .orderBy('id')
        .limit(500)
        .execute();
      return { items: rows.map(toObjective) };
    });
  }

  async getObjective(scope: TenantScope, id: string): Promise<In<typeof ObjectiveDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const o = await this.objectives(trx).where('id', '=', id).executeTakeFirst();
      if (!o) throw notFound();
      const projects = await trx
        .selectFrom('projects')
        .select(['id', 'slug', 'name', 'status'])
        .where('objective_id', '=', id)
        .orderBy('created_at')
        .limit(500)
        .execute();
      const counts = projects.length
        ? await trx
            .selectFrom('tasks')
            .select(['project_id', 'state', (eb) => eb.fn.countAll<string>().as('n')])
            .where(
              'project_id',
              'in',
              projects.map((p) => p.id),
            )
            .groupBy(['project_id', 'state'])
            .execute()
        : [];
      return {
        objective: toObjective(o),
        projects: projects.map((p) => ({
          ...p,
          taskCounts: Object.fromEntries(
            counts.filter((c) => c.project_id === p.id).map((c) => [c.state, Number(c.n)]),
          ),
        })),
      };
    });
  }

  async updateObjective(ctx: Ctx, id: string, expected: number, input: In<typeof ObjectiveUpdate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await this.objectives(trx).where('id', '=', id).executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The objective changed since you loaded it. Reload and retry.',
          { etag: `"${cur.version}"` },
        );
      if (input.status !== undefined && input.status !== cur.status)
        if (!OBJECTIVE_MOVES[cur.status]?.includes(input.status))
          throw new DomainError(
            'conflict',
            `An objective cannot move from ${cur.status} to ${input.status}.`,
          );
      if (input.ownerUserId) await assertActiveMember(trx, input.ownerUserId, 'ownerUserId');
      const changes: Partial<{
        title: string;
        description: string;
        owner_user_id: string;
        status: ObjectiveRow['status'];
        target_date: string | null;
      }> = {};
      if (input.title !== undefined) changes.title = input.title;
      if (input.description !== undefined) changes.description = input.description;
      if (input.ownerUserId !== undefined) changes.owner_user_id = input.ownerUserId;
      if (input.status !== undefined) changes.status = input.status;
      if (input.targetDate !== undefined) changes.target_date = input.targetDate;
      const r = await trx
        .updateTable('objectives')
        .set(changes)
        .where('id', '=', id)
        .where('version', '=', expected)
        .executeTakeFirst();
      if (Number(r.numUpdatedRows) !== 1)
        throw new DomainError(
          'precondition_failed',
          'The objective changed since you loaded it. Reload and retry.',
        );
      const row = await this.objectives(trx).where('id', '=', id).executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'objective.updated',
        'objective',
        id,
        { changed: Object.keys(changes), ...input, fromVersion: expected, toVersion: row.version },
        'ObjectiveUpdated',
        { objectiveId: id, companyId: row.company_id, status: row.status, version: row.version },
      );
      return toObjective(row);
    });
  }

  // ------------------------------------------------------------------ dependencies
  /**
   * `taskId` waits for `dependsOnTaskId`. Same company only (404 otherwise, so nothing outside
   * the tenant or company is disclosed); self-edges and cycles are 409. The cycle check walks the
   * graph with a recursive CTE; the task_dependency_acyclic trigger is the backstop for races.
   */
  async addDependency(
    trx: Trx,
    ctx: Ctx,
    taskId: string,
    input: In<typeof TaskDependencyCreate>,
  ): Promise<In<typeof TaskDependency>> {
    const tasks = await trx
      .selectFrom('tasks')
      .select(['id', 'company_id', 'title', 'state'])
      .where('id', 'in', [taskId, input.dependsOnTaskId])
      .execute();
    const task = tasks.find((t) => t.id === taskId);
    const on = tasks.find((t) => t.id === input.dependsOnTaskId);
    if (!task) throw notFound();
    if (!on || on.company_id !== task.company_id)
      throw new DomainError('not_found', 'The task it depends on was not found in this company.');
    if (taskId === input.dependsOnTaskId)
      throw new DomainError('conflict', 'A task cannot depend on itself.');
    if (TERMINAL_TASK_STATES.includes(task.state)) throw closedTask(task.state);
    const loop = await sql<{ found: boolean }>`
      WITH RECURSIVE reach(id) AS (
        SELECT ${input.dependsOnTaskId}::uuid
        UNION
        SELECT d.depends_on_task_id FROM task_dependencies d JOIN reach r ON d.task_id = r.id
      ) SELECT EXISTS (SELECT 1 FROM reach WHERE id = ${taskId}::uuid) AS found`.execute(trx);
    if (loop.rows[0]?.found) throw cycle('task dependencies');
    let row;
    try {
      row = await trx
        .insertInto('task_dependencies')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: task.company_id,
          task_id: taskId,
          depends_on_task_id: input.dependsOnTaskId,
          reason: input.reason,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'This dependency already exists.');
      if (isCheckViolation(e)) throw cycle('task dependencies');
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'task.dependency_added',
      'task',
      taskId,
      { dependsOnTaskId: input.dependsOnTaskId, reason: input.reason },
      'TaskDependencyAdded',
      { taskId, dependsOnTaskId: input.dependsOnTaskId },
    );
    return {
      taskId: row.task_id,
      dependsOnTaskId: row.depends_on_task_id,
      reason: row.reason,
      createdAt: iso(row.created_at),
    };
  }

  /**
   * Tasks `taskId` may wait for, searched across every project of its company (ADR-0100). The
   * company comes from the source task, never from the caller. Excluded before paging: the task
   * itself, tasks it already waits for, and tasks that already wait for it directly or
   * transitively (adding one would close a cycle). `q` is one exact task id, or words that must
   * all appear in the title. Newest first on (created_at, id); the cursor is bound to the source
   * task and the query. The picker only offers; `addDependency` re-checks everything on submit.
   */
  async dependencyCandidates(
    scope: TenantScope,
    cursors: CursorCodec,
    taskId: string,
    input: In<typeof TaskDependencyCandidateQuery>,
  ): Promise<In<typeof TaskDependencyCandidatePage>> {
    const q = input.q ?? '';
    const listScope = `dependency-candidates:${scope.tenantId}:${taskId}:${q.toLowerCase()}`;
    const after = input.cursor ? cursors.decode(listScope, input.cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      const src = await trx
        .selectFrom('tasks')
        .select(['company_id', 'project_id', 'state'])
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!src) throw notFound();
      if (TERMINAL_TASK_STATES.includes(src.state)) throw closedTask(src.state);
      const t = sql`${scope.tenantId}::uuid`;
      const self = sql`${taskId}::uuid`;
      const words = q.split(/\s+/).filter(Boolean).slice(0, 8);
      const match = isUuid(q.toLowerCase())
        ? sql`AND k.id = ${q.toLowerCase()}::uuid`
        : words.length
          ? sql`AND ${sql.join(
              words.map((w) => sql`k.title ILIKE ${`%${likeEscape(w)}%`} ESCAPE '\\'`),
              sql` AND `,
            )}`
          : sql``;
      const older = after
        ? sql`AND (k.created_at, k.id) < (${after.ts}::timestamptz, ${after.id}::uuid)`
        : sql``;
      const res = await sql<{
        id: string;
        title: string;
        state: In<typeof TaskDependencyCandidatePage>['items'][number]['state'];
        project_id: string;
        project_name: string;
        created_at: Date;
        cursor_ts: string;
      }>`
        WITH RECURSIVE waiting(id) AS (
          SELECT ${self}
          UNION
          SELECT d.task_id FROM task_dependencies d JOIN waiting w ON d.depends_on_task_id = w.id
           WHERE d.tenant_id = ${t}
        )
        SELECT k.id, k.title, k.state, k.created_at, k.created_at::text AS cursor_ts,
               p.id AS project_id, p.name AS project_name
          FROM tasks k
          JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
         WHERE k.tenant_id = ${t} AND k.company_id = ${src.company_id}::uuid
           AND k.id NOT IN (SELECT id FROM waiting)
           AND NOT EXISTS (SELECT 1 FROM task_dependencies e
                            WHERE e.tenant_id = ${t} AND e.task_id = ${self}
                              AND e.depends_on_task_id = k.id)
           ${match}
           ${older}
         ORDER BY k.created_at DESC, k.id DESC
         LIMIT ${input.limit + 1}`.execute(trx);
      return { rows: res.rows, projectId: src.project_id };
    });
    const page = rows.rows.slice(0, input.limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        id: r.id,
        title: r.title,
        state: r.state,
        projectId: r.project_id,
        projectName: r.project_name,
        sameProject: r.project_id === rows.projectId,
        createdAt: iso(r.created_at),
      })),
      nextCursor:
        rows.rows.length > input.limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  /**
   * Removes a generic dependency. An edge owned by a cross-team capability request is managed by
   * that request's workflow (CAP-005) and cannot be removed here. When it was the task's last
   * blocker, the task's run intent is evaluated (ADR-0061 §2).
   */
  async removeDependency(ctx: Ctx, taskId: string, dependsOnTaskId: string) {
    const starts = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const managed = await trx
        .selectFrom('capability_request_links as l')
        .innerJoin('capability_requests as r', 'r.id', 'l.request_id')
        .select('r.id')
        .where('l.blocked_task_id', '=', taskId)
        .where('r.provider_task_id', '=', dependsOnTaskId)
        .executeTakeFirst();
      if (managed)
        throw new DomainError(
          'conflict',
          'This dependency belongs to a capability request; it is released by that request.',
        );
      const r = await trx
        .deleteFrom('task_dependencies')
        .where('task_id', '=', taskId)
        .where('depends_on_task_id', '=', dependsOnTaskId)
        .executeTakeFirst();
      if (Number(r.numDeletedRows) !== 1) throw notFound();
      await this.audit(
        trx,
        ctx,
        'task.dependency_removed',
        'task',
        taskId,
        { dependsOnTaskId },
        'TaskDependencyRemoved',
        { taskId, dependsOnTaskId },
      );
      // ADR-0061 §2: the removed edge may have been the task's last blocker; a run authorized in
      // advance starts now. The removal stands whatever the intent's checks or dispatch decide.
      return (
        await this.runtime.startAuthorizedWork(trx, ctx, [taskId], {
          removedDependencyOn: dependsOnTaskId,
        })
      ).starts;
    });
    await this.runtime.settleAuthorizedStarts(ctx, starts);
  }
}
