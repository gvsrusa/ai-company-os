import type { Transaction } from 'kysely';
import { readTenantSecret, touchTenantSecret, type DB } from '@aicos/database';
import { resolveTenantSecret, type MasterKeyring, type VaultAccess } from '@aicos/integrations';

/**
 * The secret store from the platform worker (ADR-0047). Reads go through the transaction's
 * RLS context: in a run transaction (aicos_worker) only secrets of the run's company are
 * visible; in the relay's service transaction (app_runtime) only the tenant's.
 */
export const workerVault = (trx: Transaction<DB>, keyring: MasterKeyring | null): VaultAccess => ({
  keyring,
  read: (companyId, name) => readTenantSecret(trx, companyId, name),
  touched: (rec) => touchTenantSecret(trx, rec.companyId, rec.name),
});

/** Resolves an `env:` or `vault:` reference of a record of `companyId` in this transaction. */
export const resolveInTx = (
  trx: Transaction<DB>,
  keyring: MasterKeyring | null,
  ref: string,
  tenantId: string,
  companyId: string,
  env?: Record<string, string | undefined>,
): Promise<string> =>
  resolveTenantSecret(ref, tenantId, {
    companyId,
    vault: workerVault(trx, keyring),
    ...(env ? { env } : {}),
  });
