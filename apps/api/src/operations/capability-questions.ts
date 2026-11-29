import type { Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { isRole } from '@aicos/domain';
import { openQuestions, type DB as Schema, type MayAnswer } from '@aicos/database';

type Trx = Transaction<Schema>;

/** The platform's policy for recording an answer: the decision endpoint's `catalog.write`. */
export const mayAnswer: MayAnswer = (role) => isRole(role) && can(role, 'catalog.write');

/**
 * Provider questions waiting for `userId`'s answer (ADR-0117, ADR-0125), read from the records on
 * every call: capability requests in `needs_clarification` whose open question (the latest
 * clarification decision) is held by `userId`: handed to them, or never handed on from them as
 * the requester (packages/database capability-questions.ts, the calculation the decision endpoint
 * and the push planner use). A later question starts with the requester again. Whether the caller
 * may act (`catalog.write`, active membership) is the caller's check. Answering or cancelling
 * leaves the state, which removes it. RLS applies.
 */
export async function capabilityQuestions(trx: Trx, userId: string, requestId?: string) {
  return openQuestions(trx, { assigneeId: userId, ...(requestId ? { requestId } : {}) });
}
