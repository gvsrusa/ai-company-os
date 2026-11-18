import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

/** A stored secret as a resolver reads it: ciphertext and its binding, never a value (ADR-0047). */
export interface TenantSecretRow {
  tenantId: string;
  companyId: string;
  name: string;
  version: number;
  status: 'active' | 'revoked';
  valueCt: Buffer | null;
  dataKeyCt: Buffer | null;
  keyVersion: number | null;
}

/**
 * Reads a company's secret under the transaction's RLS context: a tenant member or service
 * principal (app_runtime), or the run-bound worker, which sees only its run's company. This is
 * the only read of the ciphertext columns; listings select metadata only.
 */
export async function readTenantSecret(
  trx: Transaction<DB>,
  companyId: string,
  name: string,
): Promise<TenantSecretRow | null> {
  const r = await trx
    .selectFrom('tenant_secrets')
    .select([
      'tenant_id',
      'company_id',
      'name',
      'status',
      'version',
      'value_ct',
      'data_key_ct',
      'key_version',
    ])
    .where('company_id', '=', companyId)
    .where('name', '=', name)
    .executeTakeFirst();
  return r
    ? {
        tenantId: r.tenant_id,
        companyId: r.company_id,
        name: r.name,
        version: r.version,
        status: r.status,
        valueCt: r.value_ct,
        dataKeyCt: r.data_key_ct,
        keyVersion: r.key_version,
      }
    : null;
}

/** Records a use of a secret (`last_used_at`), at most once a minute per secret. */
export async function touchTenantSecret(
  trx: Transaction<DB>,
  companyId: string,
  name: string,
): Promise<void> {
  await trx
    .updateTable('tenant_secrets')
    .set({ last_used_at: sql<Date>`now()` })
    .where('company_id', '=', companyId)
    .where('name', '=', name)
    .where((eb) =>
      eb.or([
        eb('last_used_at', 'is', null),
        eb('last_used_at', '<', sql<Date>`now() - interval '1 minute'`),
      ]),
    )
    .execute();
}
