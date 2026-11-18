import type { Kysely, Transaction } from 'kysely';
import type { Logger } from 'pino';
import { DomainError } from '@aicos/domain';
import {
  logTouchFailure,
  resolveTenantSecret,
  SecretStoreNotConfigured,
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

/**
 * Vault access through one transaction's RLS context (ADR-0047). The use is recorded in a
 * separate short transaction, so no secret row lock is held across the caller's outbound call.
 */
export const vaultAccess = (
  db: Kysely<DB>,
  trx: Trx,
  keyring: MasterKeyring | null,
  log?: Pick<Logger, 'warn'>,
): VaultAccess => ({
  keyring,
  read: (companyId, name) => readTenantSecret(trx, companyId, name),
  // Best effort (ADR-0047): a failed last-used update is logged with its error code only, never
  // the secret's name or value, and never fails the use.
  touched: (rec) =>
    touchTenantSecret(db, trx, rec.companyId, rec.name, logTouchFailure(log, rec.companyId)),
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
    private readonly log?: Pick<Logger, 'warn'>,
  ) {}

  /** The value of a reference; throws SecretUnavailable (never with a value in the message). */
  resolve(ref: string, use: SecretUse): Promise<string> {
    if (vaultSecretName(ref) === null) return resolveTenantSecret(ref, use.tenantId);
    const run = (trx: Trx) =>
      resolveTenantSecret(ref, use.tenantId, {
        companyId: use.companyId,
        vault: vaultAccess(this.db, trx, this.keyring, this.log),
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
