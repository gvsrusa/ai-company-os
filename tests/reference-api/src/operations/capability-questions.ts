import { sql, type Transaction } from 'kysely';
import { can } from '@aicos/authz';
import { isRole } from '@aicos/domain';
import {
  cannotAnswer,
  openQuestions,
  strandedCause,
  type DB as Schema,
  type MayAnswer,
  type OpenQuestion,
  type StrandedCause,
} from '@aicos/database';

type Trx = Transaction<Schema>;

/** The platform's policy for recording an answer: the decision endpoint's `catalog.write`. */
export const mayAnswer: MayAnswer = (role) => isRole(role) && can(role, 'catalog.write');

/**
 * Decisions only the provider side records (CAP-010): whoever recorded one on a request is a
 * provider decision-maker there and is never handed its question to answer (ADR-0125).
 */
export const PROVIDER_DECISION_KINDS = [
  'triage',
  'accepted',
  'rejected',
  'needs_clarification',
  'alternative_proposed',
  'provider_started',
  'provider_review',
  'provider_rework',
  'published',
  'scheduled',
  'consolidated',
];

/** A member of the current tenant as the people directory lists them. */
export interface DirectoryMember {
  user_id: string;
  display_name: string;
  role: string;
  state: string;
}

/** The current tenant's people (never the service principal), from the member directory. */
export async function directory(trx: Trx): Promise<DirectoryMember[]> {
  return (
    await sql<DirectoryMember>`
      SELECT user_id, display_name, role, state FROM auth.tenant_members()`.execute(trx)
  ).rows;
}

/** Everyone who recorded a provider-side decision on the request (CAP-010). */
export async function providerDeciders(trx: Trx, requestId: string): Promise<Set<string>> {
  const rows = await trx
    .selectFrom('capability_decisions')
    .select('actor_id')
    .distinct()
    .where('request_id', '=', requestId)
    .where('kind', 'in', PROVIDER_DECISION_KINDS)
    .execute();
  return new Set(rows.map((x) => x.actor_id));
}

/**
 * Who may receive the question now (ADR-0125): active members whose role may write the catalog,
 * not its holder and never a provider decision-maker on the request. The one rule the handoff
 * picker, the assignment endpoint's refusal and the owner's recovery item (ADR-0130) apply.
 */
export async function questionRecipients(
  trx: Trx,
  q: Pick<OpenQuestion, 'requestId' | 'assigneeId'>,
  members?: DirectoryMember[],
): Promise<DirectoryMember[]> {
  const deciders = await providerDeciders(trx, q.requestId);
  return (members ?? (await directory(trx))).filter(
    (m) =>
      cannotAnswer(m, mayAnswer) === null && m.user_id !== q.assigneeId && !deciders.has(m.user_id),
  );
}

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

/** A stranded question (ADR-0130), its cause, its holder's name (null: no longer listed). */
export interface Stranded {
  q: OpenQuestion;
  cause: StrandedCause;
  holderName: string | null;
  recipients: number;
}

/**
 * ADR-0130: open provider questions whose holder can no longer answer them, with why (the shared
 * `questionStranded` check, through `strandedCause`) and how many teammates could receive each
 * now. Whether the caller is an owner is the caller's check. Reinstatement, a recovery to an
 * eligible teammate, an answer or a cancellation removes a question from this list. RLS applies.
 */
export async function strandedQuestions(trx: Trx, requestId?: string): Promise<Stranded[]> {
  const out: Stranded[] = [];
  let members: DirectoryMember[] | undefined;
  for (const q of await openQuestions(trx, requestId ? { requestId } : {})) {
    const cause = await strandedCause(trx, q, mayAnswer);
    if (!cause) continue;
    members ??= await directory(trx);
    out.push({
      q,
      cause,
      holderName: members.find((m) => m.user_id === q.assigneeId)?.display_name ?? null,
      recipients: (await questionRecipients(trx, q, members)).length,
    });
  }
  return out;
}
