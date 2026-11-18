import type { Transaction } from 'kysely';
import { DomainError } from '@aicos/domain';
import type { DB as Schema, DesignRole } from '@aicos/database';

type Trx = Transaction<Schema>;

/** The caller's tenant role and design roles (DES-002). RLS scopes both reads to the tenant. */
export async function designAuthority(trx: Trx, userId: string) {
  const [m, roles] = await Promise.all([
    trx.selectFrom('memberships').select('role').where('user_id', '=', userId).executeTakeFirst(),
    trx.selectFrom('member_roles').select('role').where('user_id', '=', userId).execute(),
  ]);
  const design = new Set<DesignRole>(roles.map((r) => r.role));
  return {
    tenantRole: m?.role,
    design,
    /** Owners, admins and creative directors approve designs and design deviations. */
    canApprove: m?.role === 'owner' || m?.role === 'admin' || design.has('creative_director'),
    canAuthor: design.has('creative_director') || design.has('product_designer'),
  };
}

export async function assertDesignAuthor(trx: Trx, userId: string): Promise<void> {
  if (!(await designAuthority(trx, userId)).canAuthor)
    throw new DomainError(
      'forbidden',
      'Submitting a design concept needs the product designer or creative director role (DES-002). An owner or admin can assign it.',
    );
}

export async function assertDesignApprover(trx: Trx, userId: string, what: string): Promise<void> {
  if (!(await designAuthority(trx, userId)).canApprove)
    throw new DomainError(
      'forbidden',
      `${what} needs the creative director role, or an owner or admin (DES-002).`,
    );
}
