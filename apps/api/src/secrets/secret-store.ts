import type { Kysely, Transaction } from 'kysely';
import type { Logger } from 'pino';
import { sql } from 'kysely';
import { DomainError } from '@aicos/domain';
import {
  resolveTenantSecret,
  SecretStoreNotConfigured,
  rewrapSecret,
  SecretUnavailable,
  tenantMayUse,
  tenantSecretPrefix,
  vaultSecretName,
  type MasterKeyring,
  type VaultAccess,
} from '@aicos/integrations';
import {
  readTenantSecret,
  touchTenantSecret,
  withServiceTx,
  withTenantTx,
  type DB,
  type TenantScope,
} from '@aicos/database';

type Trx = Transaction<DB>;

/**
 * Where a vault read runs: an open tenant transaction, a new one for a verified member, or a
 * new one as the tenant's service principal (unauthenticated webhook paths).
 */
export type SecretAt = Trx | { scope: TenantScope } | { serviceTenantId: string };

/** A fresh transaction for the context's actor: the member, or the tenant's service principal. */
export const atFor = (ctx: { scope: TenantScope; actorType?: 'human' | 'service' }): SecretAt =>
  ctx.actorType === 'service' ? { serviceTenantId: ctx.scope.tenantId } : { scope: ctx.scope };

export interface SecretUse {
  tenantId: string;
  /** The company of the record holding the reference (connection, endpoint, source, …). */
  companyId: string | null;
  at: SecretAt;
}

/** Vault access through one transaction's RLS context (ADR-0047). */
export const vaultAccess = (trx: Trx, keyring: MasterKeyring | null): VaultAccess => ({
  keyring,
  read: (companyId, name) => readTenantSecret(trx, companyId, name),
  touched: (rec) => touchTenantSecret(trx, rec.companyId, rec.name),
});

/**
 * The API's secret store (INT-001, ADR-0047): resolves `env:` and `vault:` references just in
 * time and validates references a tenant stores on its records. `keyring` is null when
 * SECRET_STORE_MASTER_KEY_REF is unset: the store is off and `vault:` is refused.
 */
export class SecretStore {
  constructor(
    readonly db: Kysely<DB>,
    readonly keyring: MasterKeyring | null,
  ) {}

  /** The value of a reference; throws SecretUnavailable (never with a value in the message). */
  resolve(ref: string, use: SecretUse): Promise<string> {
    if (vaultSecretName(ref) === null) return resolveTenantSecret(ref, use.tenantId);
    const run = (trx: Trx) =>
      resolveTenantSecret(ref, use.tenantId, {
        companyId: use.companyId,
        vault: vaultAccess(trx, this.keyring),
      });
    const at = use.at;
    if ('scope' in at) return withTenantTx(this.db, at.scope, run);
    if ('serviceTenantId' in at) return withServiceTx(this.db, at.serviceTenantId, run);
    return run(at);
  }

  /** Refuses the switched-off store with a clear 503. */
  requireEnabled(): MasterKeyring {
    if (!this.keyring)
      throw new DomainError(
        'not_ready',
        'The secret store is not configured on this deployment (SECRET_STORE_MASTER_KEY_REF), so vault: secrets cannot be used.',
      );
    return this.keyring;
  }

  /**
   * Validates a tenant-chosen reference before it is stored on a record of `companyId`:
   * `env:` must be in the tenant's namespace or operator-shared (ADR-0028); `vault:` needs the
   * store switched on and an active secret of that name in the same company.
   */
  async assertUsable(
    trx: Trx,
    tenantId: string,
    companyId: string,
    refs: readonly (readonly [path: string, ref: string | null | undefined])[],
  ): Promise<void> {
    const errors: { path: string; message: string }[] = [];
    for (const [path, ref] of refs) {
      if (typeof ref !== 'string') continue;
      const name = vaultSecretName(ref);
      if (name === null) {
        if (!tenantMayUse(ref, tenantId))
          errors.push({ path, message: 'reference not permitted for this organization' });
        continue;
      }
      this.requireEnabled();
      const s = await trx
        .selectFrom('tenant_secrets')
        .select('status')
        .where('company_id', '=', companyId)
        .where('name', '=', name)
        .executeTakeFirst();
      if (s?.status !== 'active')
        errors.push({
          path,
          message: s ? `secret ${name} was revoked` : `no secret ${name} in this company`,
        });
    }
    if (errors.length)
      throw new DomainError(
        'validation_failed',
        `Secret references must be vault: secrets of this company, or env: references in this organization's namespace (env:${tenantSecretPrefix(tenantId)}…) or shared by the operator.`,
        { errors },
      );
  }
}

/**
 * A stable, value-free API problem for a credential that cannot be resolved: 503 when the
 * secret store is off, otherwise 409 naming the reference and why (not permitted, not available,
 * missing, revoked or undecryptable). Anything else is rethrown.
 */
export function credentialProblem(
  e: unknown,
  ref: string,
  tenantId: string,
  where: string,
): unknown {
  if (e instanceof SecretStoreNotConfigured)
    return new DomainError(
      'not_ready',
      `The credential (${ref}) is in the secret store, which is not configured on this deployment.`,
    );
  if (!(e instanceof SecretUnavailable)) return e;
  if (vaultSecretName(ref) !== null)
    return new DomainError('conflict', `The credential (${ref}) cannot be used: ${e.message}.`);
  return new DomainError(
    'conflict',
    tenantMayUse(ref, tenantId)
      ? `The connection's credential (${ref}) is not available to ${where}.`
      : `The connection's credential (${ref}) is not permitted for this organization.`,
  );
}

/**
 * Master-key rotation (operator, management port only): re-wraps every active secret's data
 * key that is wrapped with an older master key to the current one. Value ciphertext is never
 * read or changed. Safe to re-run: a secret replaced meanwhile is already current (skipped);
 * a data key this process cannot open is counted as failed and left as it is.
 */
export async function rotateMasterKey(
  db: Kysely<DB>,
  keyring: MasterKeyring,
  log: Logger,
): Promise<{ keyVersion: number; rewrapped: number; skipped: number; failed: number }> {
  let rewrapped = 0;
  let skipped = 0;
  let failed = 0;
  let after: string | null = null;
  for (;;) {
    const batch: { rows: RewrapRow[] } = await sql<RewrapRow>`
      SELECT * FROM auth.secret_store_rewrap_batch(${keyring.current}::integer, ${after}::uuid, 200)`.execute(
      db,
    );
    if (!batch.rows.length) break;
    for (const r of batch.rows) {
      after = r.id;
      const binding = {
        tenantId: r.tenant_id,
        companyId: r.company_id,
        name: r.name,
        version: r.version,
      };
      let w: ReturnType<typeof rewrapSecret>;
      try {
        // Only the data key is opened; the value ciphertext is not needed to re-wrap it.
        w = rewrapSecret(keyring, binding, {
          valueCt: Buffer.alloc(0),
          dataKeyCt: r.data_key_ct,
          keyVersion: r.key_version,
        });
      } catch (e) {
        if (!(e instanceof SecretUnavailable)) throw e;
        failed++;
        log.error(
          { secretId: r.id, keyVersion: r.key_version, reason: e.message },
          'secret data key could not be re-wrapped',
        );
        continue;
      }
      if (!w) continue;
      const done = await sql<{ ok: boolean }>`
        SELECT auth.secret_store_rewrap(${r.id}::uuid, ${r.version}::integer,
          ${r.key_version}::integer, ${w.keyVersion}::integer, ${w.dataKeyCt}::bytea) AS ok`.execute(
        db,
      );
      if (done.rows[0]?.ok) rewrapped++;
      else skipped++;
    }
  }
  log.info(
    { keyVersion: keyring.current, rewrapped, skipped, failed },
    'secret store master key rotation finished',
  );
  return { keyVersion: keyring.current, rewrapped, skipped, failed };
}

interface RewrapRow {
  id: string;
  tenant_id: string;
  company_id: string;
  name: string;
  version: number;
  data_key_ct: Buffer;
  key_version: number;
}
