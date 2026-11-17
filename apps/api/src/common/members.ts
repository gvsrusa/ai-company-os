import type { Transaction } from 'kysely';
import { DomainError } from '@aicos/domain';
import type { DB as Schema } from '@aicos/database';

/**
 * A person named on a record (manager, owner, reviewer) must be an active member of the current
 * tenant. RLS limits `memberships` to that tenant, so another tenant's user is simply absent.
 * Answered as a validation error on `path`; it reveals nothing beyond "not a member here".
 */
export async function assertActiveMember(
  trx: Transaction<Schema>,
  userId: string,
  path: string,
): Promise<void> {
  const m = await trx
    .selectFrom('memberships')
    .select('state')
    .where('user_id', '=', userId)
    // The service principal is not a person: it is never a manager, owner or reviewer.
    .where('role', '<>', 'service')
    .executeTakeFirst();
  if (m?.state !== 'active')
    throw new DomainError('validation_failed', `${path} must be an active member of this tenant.`, {
      errors: [{ path, message: 'not an active member of this tenant' }],
    });
}

/** Maps "would close a cycle" trigger failures (check_violation) to 409. */
export const cycle = (what: string) =>
  new DomainError('conflict', `This change would create a cycle in the ${what}.`);
