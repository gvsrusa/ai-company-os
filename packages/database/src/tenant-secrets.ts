import { sql, type Kysely, type Transaction } from 'kysely';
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Records a use of a secret (`last_used_at`, at most once a minute) without ever holding or
 * waiting for its row lock in the caller's transaction: the caller usually goes on to make an
 * outbound call, and a lock held across it would block other uses and revocation. The write runs
 * in its own short transaction with the caller's RLS context (user, tenant and run settings of
 * `trx`), skips a row that is locked (for example by a revocation in progress), and is not
 * awaited; a failure is only reported to `onError`.
 *
 * This is the one sanctioned place that sets RLS settings outside `withTenantTx`/`withUserTx`
 * (ADR-0047 decision 6): it copies only UUID-checked, transaction-local settings from `trx`,
 * never request input. A setting added to the context helpers must be added to the list below,
 * or the update matches no row (fails closed; only the use time is lost).
 */
export async function touchTenantSecret(
  db: Kysely<DB>,
  trx: Transaction<DB>,
  companyId: string,
  name: string,
  onError: (e: unknown) => void = () => undefined,
): Promise<void> {
  const ctx = await sql<{
    u: string | null;
    t: string | null;
    r: string | null;
    l: string | null;
  }>`
    SELECT current_setting('app.user_id', true) AS u, current_setting('app.tenant_id', true) AS t,
           current_setting('app.run_id', true) AS r,
           current_setting('app.spend_ledger', true) AS l`.execute(trx);
  const c = ctx.rows[0];
  const settings: [string, string][] = [];
  for (const [k, v] of [
    ['app.user_id', c?.u],
    ['app.tenant_id', c?.t],
    ['app.run_id', c?.r],
  ] as const)
    if (typeof v === 'string' && UUID.test(v)) settings.push([k, v]);
  // The worker's spend-ledger capability (withRunTx, ADR-0081): only its one fixed value.
  if (c?.l === '1') settings.push(['app.spend_ledger', '1']);
  void db
    .transaction()
    .execute(async (t) => {
      for (const [k, v] of settings) await sql`SELECT set_config(${k}, ${v}, true)`.execute(t);
      await sql`
        UPDATE tenant_secrets SET last_used_at = now()
         WHERE id IN (SELECT s.id FROM tenant_secrets s
                       WHERE s.company_id = ${companyId} AND s.name = ${name}
                         AND (s.last_used_at IS NULL OR s.last_used_at < now() - interval '1 minute')
                       FOR UPDATE SKIP LOCKED)`.execute(t);
    })
    .catch(onError);
}
