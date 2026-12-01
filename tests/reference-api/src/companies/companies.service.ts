import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { Company, CompanyCreate, CompanyPage, CompanyUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type CompaniesTable,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { CursorCodec } from '../common/cursor.js';

export interface ChangeContext {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

@Injectable()
export class CompaniesService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async create(
    trx: Transaction<Schema>,
    ctx: ChangeContext,
    input: CompanyCreate,
  ): Promise<Company> {
    let row: Selectable<CompaniesTable>;
    try {
      row = await trx
        .insertInto('companies')
        .values({
          tenant_id: ctx.scope.tenantId,
          slug: input.slug,
          name: input.name,
          status: input.status,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'A company with this slug already exists in the tenant.');
      throw e;
    }
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'company.created',
      resourceType: 'company',
      resourceId: row.id,
      metadata: { slug: row.slug, name: row.name, status: row.status },
      event: {
        type: 'CompanyCreated',
        version: row.version,
        payload: { companyId: row.id, slug: row.slug },
      },
    });
    return toCompany(row);
  }

  async list(
    scope: TenantScope,
    cursors: CursorCodec,
    limit: number,
    cursor: string | undefined,
  ): Promise<CompanyPage> {
    const listScope = `companies:${scope.tenantId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, (trx) => {
      let q = trx
        .selectFrom('companies')
        .selectAll()
        .select(sql<string>`created_at::text`.as('cursor_ts'))
        .where('tenant_id', '=', scope.tenantId);
      if (after)
        q = q.where(sql<boolean>`(created_at, id) > (${after.ts}::timestamptz, ${after.id}::uuid)`);
      return q
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit + 1)
        .execute();
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toCompany),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  async get(scope: TenantScope, id: string): Promise<Company> {
    const row = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('companies').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!row) throw notFound();
    return toCompany(row);
  }

  /** Optimistic update: succeeds only if the stored version equals `expected` (SAD §8.3). */
  async update(
    ctx: ChangeContext,
    id: string,
    expected: number,
    input: CompanyUpdate,
  ): Promise<Company> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const changes: { name?: string; status?: Company['status'] } = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.status !== undefined) changes.status = input.status;
      const row = await trx
        .updateTable('companies')
        .set(changes)
        .where('id', '=', id)
        .where('version', '=', sql<number>`${expected}::bigint`)
        .returningAll()
        .executeTakeFirst();
      if (!row) {
        const current = await trx
          .selectFrom('companies')
          .select('version')
          .where('id', '=', id)
          .executeTakeFirst();
        if (!current) throw notFound();
        throw new DomainError(
          'precondition_failed',
          'The company was modified by someone else. Reload and retry.',
          {
            etag: `"${current.version}"`,
          },
        );
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'company.updated',
        resourceType: 'company',
        resourceId: row.id,
        metadata: { changed: Object.keys(changes), fromVersion: expected, toVersion: row.version },
        event: {
          type: 'CompanyUpdated',
          version: row.version,
          payload: { companyId: row.id, changes },
        },
      });
      return toCompany(row);
    });
  }

  /** Resolves a company visible in the current tenant, or 404 (used before child writes). */
  async assertVisible(trx: Transaction<Schema>, id: string): Promise<void> {
    const row = await trx
      .selectFrom('companies')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw notFound();
  }
}

export function toCompany(r: Selectable<CompaniesTable>): Company {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    slug: r.slug,
    name: r.name,
    status: r.status,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
