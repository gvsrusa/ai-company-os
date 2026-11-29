import { sql, type Kysely } from 'kysely';
import { ACTIVE_TASK_STATES, FINISHED_TASK_STATES, type TaskListQuery } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import type { CursorCodec } from '../common/cursor.js';
import { toTask } from '../runtime/runtime.service.js';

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
  const listScope = `tasks:${scope.tenantId}:${projectId}:${q.view}:${q.state ?? '*'}`;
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
      .select([sql<string>`updated_at::text`.as('cursor_ts'), rank.as('cursor_rank')])
      .where('project_id', '=', projectId)
      .where('state', 'in', states as never);
    if (after)
      query = query.where(
        sql<boolean>`(${rank} > ${after.r} OR (${rank} = ${after.r} AND (updated_at < ${after.ts}::timestamptz
          OR (updated_at = ${after.ts}::timestamptz AND id > ${after.id}::uuid))))`,
      );
    return query
      .orderBy(rank)
      .orderBy('updated_at', 'desc')
      .orderBy('id')
      .limit(q.limit + 1)
      .execute();
  });
  const page = rows.slice(0, q.limit);
  const last = page.at(-1);
  return {
    items: page.map(toTask),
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
