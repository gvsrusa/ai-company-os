import { sql, type Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';
import { NON_BLOCKING_STATES, openDependencies } from '../common/dependencies.js';

type Trx = Transaction<Schema>;

/** One run authorization that expired while the work it waits for is still open (ADR-0174). */
export interface ExpiredAuthorization {
  id: string;
  company_id: string;
  project_id: string;
  title: string;
  intent_id: string;
  agent_id: string;
  agent_name: string;
  created_by: string;
  expires_at: Date;
  author_role: string | null;
  author_state: string | null;
  blocker_id: string;
  blocker_title: string;
  blocker_state: string;
  open_blockers: number;
}

/**
 * ADR-0174: the work queue's "authorization expired" items, derived from the records on every
 * read: an ACTIVE run intent with no bound run (none is being dispatched), past its expiry, on a
 * task that is not accepted or cancelled and still has an effective open dependency (the one
 * definition of ADR-0061 §2, `openDependencies`). The oldest open dependency is the blocker named;
 * `open_blockers` counts them all. Reading creates and changes nothing: the intent stays active
 * until it is renewed, cancelled, or failed `expired` when the last blocker clears. RLS applies.
 */
export async function expiredAuthorizations(
  trx: Trx,
  opts: { taskId?: string; companyId?: string; projectId?: string } = {},
): Promise<ExpiredAuthorization[]> {
  const deps = openDependencies(trx, sql.ref<string>('t.id'));
  const rows = await trx
    .selectFrom('task_run_intents as i')
    .innerJoin('tasks as t', 't.id', 'i.task_id')
    .innerJoin('agents as a', 'a.id', 'i.agent_id')
    .leftJoin('memberships as m', 'm.user_id', 'i.created_by')
    .innerJoinLateral(
      () => deps.orderBy('dd.created_at').orderBy('du.id').limit(1).as('b'),
      (j) => j.onTrue(),
    )
    .select([
      't.id',
      't.company_id',
      't.project_id',
      't.title',
      'i.id as intent_id',
      'i.agent_id',
      'a.name as agent_name',
      'i.created_by',
      'i.expires_at',
      'm.role as author_role',
      'm.state as author_state',
      'b.id as blocker_id',
      'b.title as blocker_title',
      'b.state as blocker_state',
      sql<number>`(SELECT count(*) FROM (${openDependencies(trx, sql.ref<string>('t.id'))}) n)::int`.as(
        'open_blockers',
      ),
    ])
    .where('i.state', '=', 'active')
    .where('i.run_id', 'is', null)
    .where('i.expires_at', '<=', sql<Date>`now()`)
    .where('t.state', 'not in', NON_BLOCKING_STATES)
    .$if(!!opts.taskId, (q) => q.where('t.id', '=', opts.taskId ?? ''))
    .$if(!!opts.companyId, (q) => q.where('t.company_id', '=', opts.companyId ?? ''))
    .$if(!!opts.projectId, (q) => q.where('t.project_id', '=', opts.projectId ?? ''))
    .orderBy('i.expires_at')
    .orderBy('t.id')
    .execute();
  return rows;
}
