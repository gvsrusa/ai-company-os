import type { Transaction } from 'kysely';
import type { DB as Schema } from '@aicos/database';

type Trx = Transaction<Schema>;

/**
 * Provider questions waiting for the requester's answer (ADR-0117), read from the records on
 * every call: capability requests in `needs_clarification` that `userId` asked for, each with the
 * clarification decision that moved it there (its latest decision into that state: a second
 * question after an answer is a new decision, so a new item). Only the requester is ever given
 * one, the only person the decision endpoint lets answer (`clarified`); whether they may act
 * (`catalog.write`, active membership) is the caller's check. Answering or cancelling leaves the
 * state, which removes it. RLS applies.
 */
export async function capabilityQuestions(trx: Trx, userId: string, requestId?: string) {
  const open = await trx
    .selectFrom('capability_requests as c')
    .innerJoin('projects as rp', 'rp.id', 'c.requester_project_id')
    .innerJoin('projects as pp', 'pp.id', 'c.provider_project_id')
    .innerJoin(
      (eb) =>
        eb
          .selectFrom('capability_decisions')
          .distinctOn('request_id')
          .select(['request_id', 'id', 'actor_id', 'reason', 'created_at'])
          .where('to_state', '=', 'needs_clarification')
          .orderBy('request_id')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .as('d'),
      (j) => j.onRef('d.request_id', '=', 'c.id'),
    )
    .select([
      'c.id',
      'c.company_id',
      'c.title',
      'c.requester_project_id',
      'rp.name as requester_name',
      'c.provider_project_id',
      'pp.name as provider_name',
      'd.id as decision_id',
      'd.actor_id',
      'd.reason',
      'd.created_at',
    ])
    .where('c.state', '=', 'needs_clarification')
    .where('c.requested_by', '=', userId)
    .$if(requestId !== undefined, (q) => q.where('c.id', '=', requestId ?? ''))
    .execute();
  return open;
}
