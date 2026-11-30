import { sql, type Kysely } from 'kysely';
import { ACTIVE_TASK_STATES, FINISHED_TASK_STATES, type TaskListQuery } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import type { CursorCodec } from '../common/cursor.js';
import { toTask } from '../runtime/runtime.service.js';
import { coordinatorPerson, tenantMembers } from './task-coordinator.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Exact PostgreSQL timestamptz text, as `updated_at::text` prints it. */
const PG_TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2})?$/;

interface Position {
  /** Position of the state in the view's priority order (0 for the finished view). */
  r: number;
  ts: string;
  id: string;
}

const invalidCursor = () => new DomainError('invalid_cursor', 'The pagination cursor is invalid.');

/**
 * ADR-0144: the project's Active or Finished tasks, filtered by project, view and state before the
 * limit, in one order: state priority (`ACTIVE_TASK_STATES`; one rank for Finished), then
 * `updated_at` descending, then id. The cursor is the last row's full sort key, sealed to the
 * tenant, project, view and state, so it pages each row exactly once on unchanged data and is
 * refused on another project or filter.
 *
 * ADR-0192: the Active view's `coordinator` filter (`mine`, `unclaimed`) narrows it by the
 * task's latest coordinator assignment before the limit, the cursor is sealed to it (and, for
 * `mine`, to the reader), and each active row carries its coordinator.
 */
export async function listTaskView(
  db: Kysely<Schema>,
  scope: TenantScope,
  projectId: string,
  cursors: CursorCodec,
  q: TaskListQuery & { view: 'active' | 'finished' },
) {
  const order: readonly string[] = q.view === 'active' ? ACTIVE_TASK_STATES : FINISHED_TASK_STATES;
  const states = q.state ? [q.state] : [...order];
  const coord = q.view === 'active' ? q.coordinator : undefined;
  const listScope = `tasks:${scope.tenantId}:${projectId}:${q.view}:${q.state ?? '*'}${
    coord ? `:${coord === 'mine' ? `mine=${scope.userId}` : coord}` : ''
  }`;
  // The task's current coordinator: its latest assignment (ADR-0192).
  const coordinator = sql<
    string | null
  >`(SELECT a.coordinator_id FROM task_coordinator_assignments a
    WHERE a.tenant_id = tasks.tenant_id AND a.task_id = tasks.id
    ORDER BY a.revision DESC LIMIT 1)`;
  const after = q.cursor ? position(cursors.open(listScope, q.cursor), order.length) : undefined;
  // array_position is 1-based; the finished view has a single rank (an expression, not the bare
  // literal ORDER BY would read as a column position).
  const rank =
    q.view === 'active'
      ? sql<number>`(array_position(${sql.val([...order])}::text[], state::text) - 1)`
      : sql<number>`(0)::int`;
  const rows = await withTenantTx(db, scope, async (trx) => {
    if (
      !(await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .executeTakeFirst())
    )
      throw new DomainError('not_found', 'The requested resource was not found.');
    let query = trx
      .selectFrom('tasks')
      .selectAll()
      .select([
        sql<string>`updated_at::text`.as('cursor_ts'),
        rank.as('cursor_rank'),
        coordinator.as('coordinator_id'),
      ])
      .where('project_id', '=', projectId)
      .where('state', 'in', states as never);
    if (coord === 'mine') query = query.where(sql<boolean>`${coordinator} = ${scope.userId}::uuid`);
    if (coord === 'unclaimed') query = query.where(sql<boolean>`${coordinator} IS NULL`);
    if (after)
      query = query.where(
        sql<boolean>`(${rank} > ${after.r} OR (${rank} = ${after.r} AND (updated_at < ${after.ts}::timestamptz
          OR (updated_at = ${after.ts}::timestamptz AND id > ${after.id}::uuid))))`,
      );
    const found = await query
      .orderBy(rank)
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .limit(q.limit + 1)
      .execute();
    const members =
      q.view === 'active' && found.some((r) => r.coordinator_id) ? await tenantMembers(trx) : null;
    return found.map((r) => ({
      ...r,
      coordinator:
        q.view === 'active'
          ? r.coordinator_id && members
            ? coordinatorPerson(members, r.coordinator_id, scope.userId)
            : null
          : undefined,
    }));
  });
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map((r) =>
      r.coordinator === undefined ? toTask(r) : { ...toTask(r), coordinator: r.coordinator },
    ),
    nextCursor:
      rows.length > q.limit && last
        ? cursors.seal(listScope, {
            r: Number(last.cursor_rank),
            ts: last.cursor_ts,
            id: last.id,
          } satisfies Position)
        : null,
  };
}

function position(v: unknown, ranks: number): Position {
  const p = v as Partial<Position> | null;
  if (
    typeof p !== 'object' ||
    p === null ||
    !Number.isInteger(p.r) ||
    (p.r as number) < 0 ||
    (p.r as number) >= ranks ||
    typeof p.ts !== 'string' ||
    !PG_TS.test(p.ts) ||
    typeof p.id !== 'string' ||
    !UUID.test(p.id)
  )
    throw invalidCursor();
  return p as Position;
}
