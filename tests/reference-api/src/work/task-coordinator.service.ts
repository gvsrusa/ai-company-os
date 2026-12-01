import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { TaskCoordinator, TaskCoordinatorPerson } from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ChangeContext } from '../companies/companies.service.js';

type View = z.infer<typeof TaskCoordinator>;
type Person = z.infer<typeof TaskCoordinatorPerson>;
interface Member {
  user_id: string;
  display_name: string;
  role: string;
  state: string;
}

const CLOSED = new Set(['accepted', 'cancelled']);
const MAY_COORDINATE = new Set(['owner', 'admin', 'member']);
const HISTORY = 20;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
/** Sentinel: the compare-and-set lost (stale If-Match, or a racing claim took the revision). */
class Stale extends Error {}

/** The current tenant's members by id (names and states), read through the directory. */
export async function tenantMembers(trx: Transaction<Schema>): Promise<Map<string, Member>> {
  const rows = (
    await sql<Member>`SELECT user_id, display_name, role, state FROM auth.tenant_members()`.execute(
      trx,
    )
  ).rows;
  return new Map(rows.map((m) => [m.user_id, m]));
}

/** A coordinator as shown: suspended members stay identifiable until replaced. */
export function coordinatorPerson(
  members: Map<string, Member>,
  userId: string,
  readerId: string,
): Person {
  const m = members.get(userId);
  return {
    id: userId,
    name: m?.display_name ?? `a former member (${userId.slice(0, 8)})`,
    you: userId === readerId,
    state: m?.state === 'active' ? 'active' : 'suspended',
  };
}

/**
 * ADR-0192: a task's coordinator, the person who agreed to move it forward. Stored as an
 * append-only assignment history apart from the task (`task_coordinator_assignments`), so
 * taking or handing off a task changes neither its version (a run authorization binds it), its
 * assignee, its reviewer nor its runs, and grants no review or execution authority. Each change
 * is a compare-and-set on the coordination revision; the database lets exactly one racing claim
 * stand and accepts only an active owner, admin or member of the tenant for an open task.
 */
@Injectable()
export class TaskCoordinatorService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async get(scope: TenantScope, role: Role, taskId: string): Promise<View> {
    return withTenantTx(this.db, scope, (trx) => this.read(trx, scope, role, taskId));
  }

  private async read(
    trx: Transaction<Schema>,
    scope: TenantScope,
    role: Role,
    taskId: string,
  ): Promise<View> {
    const task = await trx
      .selectFrom('tasks')
      .select(['id', 'project_id', 'state'])
      .where('id', '=', taskId)
      .executeTakeFirst();
    if (!task) throw notFound();
    const rows = await trx
      .selectFrom('task_coordinator_assignments')
      .select([
        'revision',
        'coordinator_id',
        'previous_coordinator_id',
        'assigned_by',
        'created_at',
      ])
      .where('task_id', '=', taskId)
      .orderBy('revision', 'desc')
      .limit(HISTORY)
      .execute();
    const members = await tenantMembers(trx);
    const person = (id: string) => coordinatorPerson(members, id, scope.userId);
    const latest = rows[0];
    const open = !CLOSED.has(task.state);
    const permitted = can(role, 'task.write');
    return {
      taskId,
      projectId: task.project_id,
      revision: latest?.revision ?? 0,
      coordinator: latest ? person(latest.coordinator_id) : null,
      assignedBy: latest ? person(latest.assigned_by) : null,
      assignedAt: latest ? latest.created_at.toISOString() : null,
      history: rows.map((r) => ({
        revision: r.revision,
        coordinator: person(r.coordinator_id),
        previous: r.previous_coordinator_id ? person(r.previous_coordinator_id) : null,
        assignedBy: person(r.assigned_by),
        assignedAt: r.created_at.toISOString(),
      })),
      open,
      changePermitted: permitted && open,
      changeLabel: !open
        ? `The task is ${task.state}, so its coordinator no longer changes`
        : permitted
          ? latest
            ? 'Hand off'
            : 'Take responsibility'
          : 'Owners, admins and members can take responsibility for a task',
      candidates:
        permitted && open
          ? [...members.values()]
              .filter(
                (m) =>
                  m.state === 'active' &&
                  MAY_COORDINATE.has(m.role) &&
                  m.user_id !== latest?.coordinator_id,
              )
              .map((m) => ({ id: m.user_id, name: m.display_name }))
          : [],
    };
  }

  /** Take (own id) or hand off (another member): `expected` is the revision read, 0 if none. */
  async put(
    ctx: ChangeContext,
    role: Role,
    taskId: string,
    expected: number,
    coordinatorId: string,
  ): Promise<View> {
    try {
      return await withTenantTx(this.db, ctx.scope, async (trx) => {
        // A share lock: a racing acceptance or cancellation waits for this or is seen by it.
        const task = await trx
          .selectFrom('tasks')
          .select(['id', 'company_id', 'project_id', 'state'])
          .where('id', '=', taskId)
          .forShare()
          .executeTakeFirst();
        if (!task) throw notFound();
        if (CLOSED.has(task.state))
          throw new DomainError(
            'task_coordination_closed',
            `The task is ${task.state}, so its coordinator no longer changes; nothing was recorded.`,
          );
        const latest = await trx
          .selectFrom('task_coordinator_assignments')
          .select(['revision', 'coordinator_id'])
          .where('task_id', '=', taskId)
          .orderBy('revision', 'desc')
          .limit(1)
          .executeTakeFirst();
        if ((latest?.revision ?? 0) !== expected) throw new Stale();
        const members = await tenantMembers(trx);
        const m = members.get(coordinatorId);
        // Another tenant's user is indistinguishable from a stranger: neither is a member here.
        if (!m || m.state !== 'active' || !MAY_COORDINATE.has(m.role))
          throw new DomainError(
            'coordinator_not_eligible',
            !m
              ? 'That person is not a member of this workspace, so they cannot coordinate the task; nothing was recorded.'
              : m.state !== 'active'
                ? `${m.display_name} is ${m.state === 'suspended' ? 'suspended' : 'not yet an active member'}, so they cannot take the task; nothing was recorded.`
                : `${m.display_name} is an auditor, who cannot change tasks, so they cannot take the task; nothing was recorded.`,
          );
        // Already theirs: nothing changes, and nothing is recorded.
        if (latest?.coordinator_id === coordinatorId)
          return this.read(trx, ctx.scope, role, taskId);
        let revision: number;
        try {
          const ins = await trx
            .insertInto('task_coordinator_assignments')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: task.company_id,
              project_id: task.project_id,
              task_id: taskId,
              revision: expected + 1,
              coordinator_id: coordinatorId,
              assigned_by: ctx.scope.userId,
            })
            .returning('revision')
            .executeTakeFirstOrThrow();
          revision = ins.revision;
        } catch (e) {
          if ((e as { code?: string }).code === '23505') throw new Stale();
          throw e;
        }
        await recordChange(trx, {
          tenantId: ctx.scope.tenantId,
          actorId: ctx.scope.userId,
          correlationId: ctx.correlationId,
          action:
            coordinatorId === ctx.scope.userId
              ? 'task.coordinator_taken'
              : 'task.coordinator_handed_off',
          resourceType: 'task',
          resourceId: taskId,
          metadata: {
            coordinatorId,
            previousCoordinatorId: latest?.coordinator_id ?? null,
            revision,
          },
          event: {
            type: 'TaskCoordinatorChanged',
            version: revision,
            payload: { taskId, projectId: task.project_id, coordinatorId },
          },
        });
        return this.read(trx, ctx.scope, role, taskId);
      });
    } catch (e) {
      if (!(e instanceof Stale)) throw e;
      // The claim lost: say who holds the task now, so the reader can decide what to do.
      const now = await this.get(ctx.scope, role, taskId);
      const who = now.coordinator
        ? now.coordinator.you
          ? 'You already coordinate it'
          : `${now.coordinator.name} now coordinates it`
        : 'Nobody coordinates it now';
      throw new DomainError(
        'task_coordinator_changed',
        `Someone changed who is responsible for this task since you read it; nothing was recorded. ${who}. Reload, then take it or hand it off from there.`,
        { etag: `"${now.revision}"` },
      );
    }
  }
}
