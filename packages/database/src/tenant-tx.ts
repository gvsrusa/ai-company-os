import { sql, type Kysely, type Transaction } from 'kysely';
import type { DB } from './schema.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertUuid(name: string, value: string): void {
  if (!UUID.test(value)) throw new TypeError(`${name} must be a UUID`);
}

export interface TenantScope {
  /** Internal user id of the verified principal. */
  userId: string;
  /** Tenant whose active membership has already been verified for this request. */
  tenantId: string;
}

/**
 * Runs `fn` in a transaction whose RLS context is the given tenant (SAD §5.3).
 * Settings are transaction-local (`set_config(..., true)` ≡ SET LOCAL), so a pooled
 * connection never carries tenant context beyond this transaction.
 * Callers MUST verify membership before invoking this; RLS is defense in depth.
 */
export async function withTenantTx<T>(
  db: Kysely<DB>,
  scope: TenantScope,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  assertUuid('userId', scope.userId);
  assertUuid('tenantId', scope.tenantId);
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.user_id', ${scope.userId}, true),
                     set_config('app.tenant_id', ${scope.tenantId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** Transaction with only the verified user in context (identity functions, idempotency store). */
export async function withUserTx<T>(
  db: Kysely<DB>,
  userId: string,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  assertUuid('userId', userId);
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.user_id', ${userId}, true)`.execute(trx);
    return fn(trx);
  });
}

/** Sets tenant context inside an already-open user transaction (e.g. right after creating a tenant). */
export async function enterTenant(trx: Transaction<DB>, tenantId: string): Promise<void> {
  assertUuid('tenantId', tenantId);
  await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
}

export interface RunScope {
  tenantId: string;
  runId: string;
}

/**
 * Worker transaction bound to one run (ADR-0023). Use only with the `aicos_worker` role and only
 * after the work envelope has been verified; RLS then limits the worker to that run.
 *
 * It also declares the spend-ledger capability (`app.spend_ledger`, ADR-0081): this code
 * reserves every paid model call before sending it, so it may execute `ledger`-route work.
 * Worker code from before the ledger never set it and sees no such run.
 */
export async function withRunTx<T>(
  db: Kysely<DB>,
  scope: RunScope,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  assertUuid('tenantId', scope.tenantId);
  assertUuid('runId', scope.runId);
  return db.transaction().execute(async (trx) => {
    await sql`SELECT set_config('app.tenant_id', ${scope.tenantId}, true),
                     set_config('app.run_id', ${scope.runId}, true),
                     set_config('app.spend_ledger', '1', true)`.execute(trx);
    return fn(trx);
  });
}

/**
 * Transaction acting as the tenant's service principal (ADR-0036): background work with no
 * person behind it (event relay, reconciliation, automatic ingestion). The principal is created
 * on first use by a narrow definer function; it has no login and is audited as `service`.
 * Callers must check the action against the authz matrix (`can('service', …)`) first.
 */
export async function withServiceTx<T>(
  db: Kysely<DB>,
  tenantId: string,
  fn: (trx: Transaction<DB>, scope: TenantScope) => Promise<T>,
): Promise<T> {
  assertUuid('tenantId', tenantId);
  return db.transaction().execute(async (trx) => {
    const r = await sql<{
      id: string;
    }>`SELECT auth.service_principal(${tenantId}::uuid) AS id`.execute(trx);
    const userId = r.rows[0]?.id;
    if (!userId) throw new Error('service principal unavailable');
    await sql`SELECT set_config('app.user_id', ${userId}, true),
                     set_config('app.tenant_id', ${tenantId}, true)`.execute(trx);
    return fn(trx, { userId, tenantId });
  });
}
