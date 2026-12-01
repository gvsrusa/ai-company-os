import { sql, type RawBuilder, type Transaction } from 'kysely';
import type { TaskState } from '@aicos/domain';
import type { DB } from '@aicos/database';

type Trx = Transaction<DB>;

/** Dependency states that no longer hold a dependent back: done, or withdrawn. */
export const NON_BLOCKING_STATES: TaskState[] = ['accepted', 'cancelled'];
/** Capability requests whose delivery released (or held for another reason) their consumer tasks. */
export const DELIVERED_CAPABILITY_STATES = [
  'published',
  'consumer_integration',
  'verified_closed',
] as const;

/**
 * The effective open dependencies of a task (ORG-003, CAP-005; ADR-0061 §2): every dependency
 * edge whose task is neither accepted nor cancelled, except the edge to the provider task of a
 * capability request that links this task and has been delivered — the delivery released the
 * consumer, so its provider task no longer holds it even before someone accepts it.
 *
 * `dependent` is a task id, or a column reference (`sql.ref('w.id')`) for a correlated
 * subquery. Run readiness, run intents, the ready transition, capability delivery and the
 * dependents an acceptance unblocks all use this one definition.
 */
export function openDependencies(trx: Trx, dependent: string | RawBuilder<string>) {
  const dep = typeof dependent === 'string' ? sql<string>`${dependent}::uuid` : dependent;
  return trx
    .selectFrom('task_dependencies as dd')
    .innerJoin('tasks as du', 'du.id', 'dd.depends_on_task_id')
    .select(['du.id', 'du.title', 'du.state'])
    .where(sql<boolean>`dd.task_id = ${dep}`)
    .where('du.state', 'not in', NON_BLOCKING_STATES)
    .where(({ not, exists }) =>
      not(
        exists(
          trx
            .selectFrom('capability_request_links as dcl')
            .innerJoin('capability_requests as dcr', 'dcr.id', 'dcl.request_id')
            .select('dcr.id')
            .where(sql<boolean>`dcl.blocked_task_id = ${dep}`)
            .where(sql<boolean>`dcr.provider_task_id = du.id`)
            .where('dcr.state', 'in', DELIVERED_CAPABILITY_STATES),
        ),
      ),
    );
}

/** The first effective open dependency of `taskId`, if any (oldest edge first). */
export function firstOpenDependency(trx: Trx, taskId: string) {
  return openDependencies(trx, taskId)
    .orderBy('dd.created_at')
    .orderBy('dd.depends_on_task_id')
    .executeTakeFirst();
}
