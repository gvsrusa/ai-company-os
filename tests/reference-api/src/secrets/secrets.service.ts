import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { TenantSecret } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { sealSecret } from '@aicos/integrations';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
  type TenantSecretsTable,
} from '@aicos/database';
import { DB, SECRET_STORE } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { SecretStore } from './secret-store.js';

type Trx = Transaction<Schema>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const stale = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');

/** Every column but the ciphertext: listings and responses never select a value. */
const METADATA = [
  'id',
  'tenant_id',
  'company_id',
  'name',
  'status',
  'version',
  'created_at',
  'updated_at',
  'revoked_at',
  'last_used_at',
] as const;
type Meta = Pick<Selectable<TenantSecretsTable>, (typeof METADATA)[number]>;

const toSecret = (s: Meta): z.infer<typeof TenantSecret> => ({
  companyId: s.company_id,
  name: s.name,
  reference: `vault:${s.name}`,
  status: s.status,
  version: s.version,
  createdAt: s.created_at.toISOString(),
  updatedAt: s.updated_at.toISOString(),
  lastUsedAt: s.last_used_at ? s.last_used_at.toISOString() : null,
  revokedAt: s.revoked_at ? s.revoked_at.toISOString() : null,
});

/**
 * Write-only tenant secret store (INT-001, ADR-0047). Values are encrypted before they reach
 * the database and never returned, logged, audited or put on the outbox: audit and events carry
 * the company, name and version only.
 */
@Injectable()
export class SecretsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(SECRET_STORE) private readonly store: SecretStore,
  ) {}

  private async company(trx: Trx, companyId: string) {
    const c = await trx
      .selectFrom('companies')
      .select('id')
      .where('id', '=', companyId)
      .executeTakeFirst();
    if (!c) throw notFound();
  }

  async list(ctx: Ctx, companyId: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx
        .selectFrom('tenant_secrets')
        .select(METADATA)
        .where('company_id', '=', companyId)
        .orderBy('name')
        .execute();
      return { items: rows.map(toSecret), storeConfigured: this.store.keyring !== null };
    });
  }

  /**
   * Creates (no If-Match) or replaces (If-Match: the current version) a secret. Setting a
   * revoked name again is a replacement of its tombstone. The value is sealed under the
   * version it will have, so the ciphertext cannot be moved to another version or row.
   */
  async put(
    ctx: Ctx,
    companyId: string,
    name: string,
    value: string,
    expected: number | null,
  ): Promise<{ created: boolean; secret: z.infer<typeof TenantSecret> }> {
    const keyring = this.store.requireEnabled();
    const binding = (version: number) => ({
      tenantId: ctx.scope.tenantId,
      companyId,
      name,
      version,
    });
    try {
      return await withTenantTx(this.db, ctx.scope, async (trx) => {
        await this.company(trx, companyId);
        const cur = await trx
          .selectFrom('tenant_secrets')
          .select(['id', 'version', 'status'])
          .where('company_id', '=', companyId)
          .where('name', '=', name)
          .forUpdate()
          .executeTakeFirst();
        if (!cur) {
          if (expected !== null) throw notFound();
          const sealed = sealSecret(keyring, binding(1), value);
          const row = await trx
            .insertInto('tenant_secrets')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: companyId,
              name,
              value_ct: sealed.valueCt,
              data_key_ct: sealed.dataKeyCt,
              key_version: sealed.keyVersion,
              created_by: ctx.scope.userId,
              updated_by: ctx.scope.userId,
            })
            .returning(METADATA)
            .executeTakeFirstOrThrow();
          await this.audit(trx, ctx, 'tenant_secret.created', row, 'TenantSecretCreated');
          return { created: true, secret: toSecret(row) };
        }
        if (expected === null)
          throw new DomainError(
            'precondition_required',
            'This secret already exists: replacing it requires If-Match with its current version.',
          );
        if (cur.version !== expected) throw stale();
        const next = cur.version + 1;
        const sealed = sealSecret(keyring, binding(next), value);
        const row = await trx
          .updateTable('tenant_secrets')
          .set({
            status: 'active',
            version: next,
            value_ct: sealed.valueCt,
            data_key_ct: sealed.dataKeyCt,
            key_version: sealed.keyVersion,
            updated_by: ctx.scope.userId,
            revoked_at: null,
            revoked_by: null,
          })
          .where('id', '=', cur.id)
          .where('version', '=', expected)
          .returning(METADATA)
          .executeTakeFirst();
        if (!row) throw stale();
        await this.audit(trx, ctx, 'tenant_secret.replaced', row, 'TenantSecretReplaced', {
          wasRevoked: cur.status === 'revoked',
        });
        return { created: false, secret: toSecret(row) };
      });
    } catch (e) {
      // Two first PUTs raced: the loser is told so instead of overwriting without If-Match.
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'This secret was created concurrently; read it and replace it with If-Match.',
        );
      throw e;
    }
  }

  /** Revokes: the ciphertext is destroyed and the name stays as a tombstone. */
  async revoke(ctx: Ctx, companyId: string, name: string, expected: number) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      const cur = await trx
        .selectFrom('tenant_secrets')
        .select(['id', 'version', 'status'])
        .where('company_id', '=', companyId)
        .where('name', '=', name)
        .forUpdate()
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected) throw stale();
      if (cur.status === 'revoked')
        throw new DomainError('conflict', 'This secret is already revoked.');
      const row = await trx
        .updateTable('tenant_secrets')
        .set({
          status: 'revoked',
          version: cur.version + 1,
          value_ct: null,
          data_key_ct: null,
          key_version: null,
          revoked_at: sql<Date>`now()`,
          revoked_by: ctx.scope.userId,
          updated_by: ctx.scope.userId,
        })
        .where('id', '=', cur.id)
        .returning(METADATA)
        .executeTakeFirstOrThrow();
      await this.audit(trx, ctx, 'tenant_secret.revoked', row, 'TenantSecretRevoked');
      return toSecret(row);
    });
  }

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    row: Meta,
    event: string,
    extra: Record<string, unknown> = {},
  ) {
    // Name and version only: never the value, its ciphertext or its length.
    const metadata = { companyId: row.company_id, name: row.name, version: row.version, ...extra };
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'tenant_secret',
      resourceId: row.id,
      metadata,
      event: { type: event, version: row.version, payload: { id: row.id, ...metadata } },
    });
  }
}
