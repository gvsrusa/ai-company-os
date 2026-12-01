import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { ProjectNextTask, ProjectNextTaskUpdate } from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { CodingSetupService } from '../work/coding-setup.service.js';
import type { ChangeContext } from '../companies/companies.service.js';

type View = z.infer<typeof ProjectNextTask>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const stale = () =>
  new DomainError(
    'precondition_failed',
    'The next task changed since it was read; reload to see the current choice.',
  );
const closed = (state: string) =>
  new DomainError(
    'next_task_unavailable',
    `The task is ${state}, so it cannot be the next task; nothing was recorded.`,
  );
const CLOSED = new Set(['accepted', 'cancelled']);

/**
 * ADR-0182: a project's Next task. One stored choice per project (`project_next_tasks`), never
 * part of the task, so choosing changes neither the task nor its version and cannot invalidate a
 * run authorization; the task's acceptance or cancellation clears it in the same transaction
 * (database trigger). Choosing or clearing is a compare-and-set on the choice's version.
 * Choosing starts, authorizes, reserves and dispatches nothing; the readiness shown is the
 * runnable-work judgement of the chosen task (`CodingSetupService.nextTaskReadiness`).
 */
@Injectable()
export class NextTaskService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CodingSetupService) private readonly codingSetup: CodingSetupService,
  ) {}

  /**
   * ADR-0187: `cursor` continues the chosen task's employee check ("Check more employees"); it
   * is this reader's, for this project (else `invalid_cursor`), and restarts the check when the
   * choice changed since. Continuing starts, authorizes and reserves nothing.
   */
  async get(
    scope: TenantScope,
    role: Role,
    projectId: string,
    cursor?: string,
    /** ADR-0191: run the repository-free employee check ("Find an employee for this task"). */
    find = false,
  ): Promise<View> {
    const r = await withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      const row = await trx
        .selectFrom('project_next_tasks as n')
        .leftJoin('tasks as t', 't.id', 'n.task_id')
        .select([
          'n.version',
          'n.task_id',
          'n.updated_by',
          'n.updated_at',
          'n.cleared_state',
          't.title',
          't.state',
          't.version as task_version',
        ])
        .where('n.project_id', '=', projectId)
        .executeTakeFirst();
      const member = row
        ? (
            await sql<{ display_name: string }>`
              SELECT display_name FROM auth.tenant_members() WHERE user_id = ${row.updated_by}`.execute(
              trx,
            )
          ).rows[0]
        : undefined;
      return { project, row, member };
    });
    const { project, row, member } = r;
    // A choice cleared since (accepted, cancelled, by hand) leaves nothing to continue.
    if (cursor && !row?.task_id) this.codingSetup.checkNextTaskCursor(scope, projectId, cursor);
    const permitted = can(role, 'task.write');
    const task =
      row?.task_id && row.title !== null && row.state !== null && row.task_version !== null
        ? { id: row.task_id, title: row.title, state: row.state, version: row.task_version }
        : null;
    return {
      projectId,
      companyId: project.company_id,
      version: row?.version ?? 0,
      task,
      updatedBy: row
        ? {
            id: row.updated_by,
            name:
              row.updated_by === scope.userId
                ? 'you'
                : (member?.display_name ?? `a former member (${row.updated_by.slice(0, 8)})`),
          }
        : null,
      updatedAt: row ? row.updated_at.toISOString() : null,
      clearedBy: row?.cleared_state ?? null,
      choosePermitted: permitted,
      chooseLabel: permitted
        ? 'Choose the next task'
        : 'Owners, admins and members can choose the next task',
      readiness: task
        ? await this.codingSetup.nextTaskReadiness(scope, role, projectId, task.id, {
            version: row?.version ?? 0,
            ...(cursor ? { cursor } : {}),
            find,
          })
        : null,
      generatedAt: new Date().toISOString(),
    } as View;
  }

  /** Compare-and-set: `expected` is the stored version, 0 while the project never had one. */
  async put(
    ctx: ChangeContext,
    role: Role,
    projectId: string,
    expected: number,
    input: z.infer<typeof ProjectNextTaskUpdate>,
  ): Promise<View> {
    await withTenantTx(this.db, ctx.scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      if (input.taskId) {
        // A share lock: an acceptance or cancellation racing this choice waits for it (and then
        // clears it) or has committed, and is seen here.
        const task = await trx
          .selectFrom('tasks')
          .select(['id', 'state'])
          .where('id', '=', input.taskId)
          .where('project_id', '=', projectId)
          .forShare()
          .executeTakeFirst();
        if (!task)
          throw new DomainError('not_found', 'The task was not found among this project’s tasks.');
        if (CLOSED.has(task.state)) throw closed(task.state);
      }
      const current = await trx
        .selectFrom('project_next_tasks')
        .select(['version', 'task_id'])
        .where('project_id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      let version: number;
      if (expected === 0) {
        if (current) throw stale();
        const ins = await trx
          .insertInto('project_next_tasks')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: project.company_id,
            project_id: projectId,
            task_id: input.taskId,
            updated_by: ctx.scope.userId,
          })
          .onConflict((oc) => oc.columns(['tenant_id', 'project_id']).doNothing())
          .returning('version')
          .executeTakeFirst();
        if (!ins) throw stale();
        version = ins.version;
      } else {
        if (!current || current.version !== expected) throw stale();
        const up = await trx
          .updateTable('project_next_tasks')
          .set({ task_id: input.taskId, updated_by: ctx.scope.userId })
          .where('project_id', '=', projectId)
          .where('version', '=', expected)
          .returning('version')
          .executeTakeFirst();
        if (!up) throw stale();
        version = up.version;
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: input.taskId ? 'project.next_task_chosen' : 'project.next_task_cleared',
        resourceType: 'project',
        resourceId: projectId,
        metadata: { taskId: input.taskId, previousTaskId: current?.task_id ?? null, version },
        event: {
          type: 'ProjectNextTaskChanged',
          version,
          payload: { projectId, taskId: input.taskId },
        },
      });
    });
    return this.get(ctx.scope, role, projectId);
  }
}
