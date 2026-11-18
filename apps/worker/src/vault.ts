import type { Kysely, Transaction } from 'kysely';
import type { Logger } from 'pino';
import { readTenantSecret, touchTenantSecret, type DB } from '@aicos/database';
import {
  logTouchFailure,
  resolveTenantSecret,
  type MasterKeyring,
  type VaultAccess,
} from '@aicos/integrations';

/** What a worker path needs to resolve vault: references: its pool and the keyring. */
export interface WorkerSecrets {
  /** The pool `trx` came from; uses are recorded in their own short transactions. */
  db: Kysely<DB>;
  /** SECRET_STORE_MASTER_KEY_REF; null: vault: references are refused. */
  keyring: MasterKeyring | null;
  /** Where a failed last-used update is reported (never the secret's name or value). */
  log?: Pick<Logger, 'warn'>;
}

/**
 * The secret store from the platform worker (ADR-0047). Reads go through the transaction's
 * RLS context: in a run transaction (aicos_worker) only secrets of the run's company are
 * visible; in the relay's service transaction (app_runtime) only the tenant's. Recording the use
 * never holds the secret's row lock across the outbound call that follows.
 */
export const workerVault = (trx: Transaction<DB>, secrets: WorkerSecrets): VaultAccess => ({
  keyring: secrets.keyring,
  read: (companyId, name) => readTenantSecret(trx, companyId, name),
  touched: (rec) =>
    touchTenantSecret(
      secrets.db,
      trx,
      rec.companyId,
      rec.name,
      logTouchFailure(secrets.log, rec.companyId),
    ),
});

/** Resolves an `env:` or `vault:` reference of a record of `companyId` in this transaction. */
export const resolveInTx = (
  trx: Transaction<DB>,
  secrets: WorkerSecrets,
  ref: string,
  tenantId: string,
  companyId: string,
  env?: Record<string, string | undefined>,
): Promise<string> =>
  resolveTenantSecret(ref, tenantId, {
    companyId,
    vault: workerVault(trx, secrets),
    ...(env ? { env } : {}),
  });
