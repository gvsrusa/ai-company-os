import { sql, type Kysely, type Transaction } from 'kysely';
import type { MembershipState, Role } from '@aicos/domain';
import type { DB } from './schema.js';

type Executor = Kysely<DB> | Transaction<DB>;

/** Maps a *verified* OIDC principal to the internal user id (ADR-0020). */
export async function upsertOidcUser(
  db: Executor,
  issuer: string,
  subject: string,
  displayName: string,
): Promise<string> {
  const r = await sql<{
    id: string;
  }>`SELECT auth.upsert_oidc_user(${issuer}, ${subject}, ${displayName}) AS id`.execute(db);
  const id = r.rows[0]?.id;
  if (!id) throw new Error('user mapping failed');
  return id;
}

/** Caller's active role in the tenant, or null. Requires app.user_id in the transaction. */
export async function membershipRole(trx: Transaction<DB>, tenantId: string): Promise<Role | null> {
  const r = await sql<{
    role: Role | null;
  }>`SELECT auth.membership_role(${tenantId}::uuid) AS role`.execute(trx);
  return r.rows[0]?.role ?? null;
}

export interface MembershipRow {
  tenant_id: string;
  tenant_slug: string;
  tenant_name: string;
  role: Role;
  state: MembershipState;
}

export async function myMemberships(trx: Transaction<DB>): Promise<MembershipRow[]> {
  const r = await sql<MembershipRow>`SELECT * FROM auth.my_memberships()`.execute(trx);
  return r.rows;
}

export async function currentProfile(
  trx: Transaction<DB>,
): Promise<{ id: string; display_name: string } | null> {
  const r = await sql<{
    id: string;
    display_name: string;
  }>`SELECT * FROM auth.current_profile()`.execute(trx);
  return r.rows[0] ?? null;
}
