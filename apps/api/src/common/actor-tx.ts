import type { Kysely, Transaction } from 'kysely';
import { withServiceTx, withTenantTx, type DB, type TenantScope } from '@aicos/database';

/** Who acts: a verified person (default) or the tenant's service principal (ADR-0036/0037). */
export interface ActorCtx {
  scope: TenantScope;
  correlationId: string;
  /** `service` only for background work started by the scheduler, never from a request. */
  actorType?: 'human' | 'service';
}

/**
 * Runs `fn` in a transaction acting as the context's actor: withTenantTx for a person, or
 * withServiceTx (the only way to act as the service principal) for background work. The
 * principal resolved for the tenant must be the one the context names.
 */
export function actorTx<T>(
  db: Kysely<DB>,
  ctx: ActorCtx,
  fn: (trx: Transaction<DB>) => Promise<T>,
): Promise<T> {
  if (ctx.actorType !== 'service') return withTenantTx(db, ctx.scope, fn);
  return withServiceTx(db, ctx.scope.tenantId, (trx, scope) => {
    if (scope.userId !== ctx.scope.userId)
      throw new Error('service context does not name the tenant service principal');
    return fn(trx);
  });
}
