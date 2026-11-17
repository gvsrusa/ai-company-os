import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { Project, ProjectCreate, ProjectPage } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type ProjectsTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { CursorCodec } from '../common/cursor.js';
import type { ChangeContext } from '../companies/companies.service.js';

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

@Injectable()
export class ProjectsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /**
   * Creates a project under a company that must be visible in the caller's tenant.
   * tenant_id comes from the verified context, never from the request body (SAD §8.1).
   */
  async create(
    trx: Transaction<Schema>,
    ctx: ChangeContext,
    companyId: string,
    input: ProjectCreate,
  ): Promise<Project> {
    const company = await trx
      .selectFrom('companies')
      .select('id')
      .where('id', '=', companyId)
      .executeTakeFirst();
    if (!company) throw notFound();
    let row: Selectable<ProjectsTable>;
    try {
      row = await trx
        .insertInto('projects')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          slug: input.slug,
          name: input.name,
          description: input.description,
          status: input.status,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'A project with this slug already exists in the company.',
        );
      throw e;
    }
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'project.created',
      resourceType: 'project',
      resourceId: row.id,
      metadata: { companyId, slug: row.slug, name: row.name, status: row.status },
      event: {
        type: 'ProjectCreated',
        version: row.version,
        payload: { projectId: row.id, companyId, slug: row.slug },
      },
    });
    return toProject(row);
  }

  async list(
    scope: TenantScope,
    companyId: string,
    cursors: CursorCodec,
    limit: number,
    cursor: string | undefined,
  ): Promise<ProjectPage> {
    const listScope = `projects:${scope.tenantId}:${companyId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      const company = await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst();
      if (!company) throw notFound();
      let q = trx
        .selectFrom('projects')
        .selectAll()
        .select(sql<string>`created_at::text`.as('cursor_ts'))
        .where('company_id', '=', companyId);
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
      items: page.map(toProject),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  async get(scope: TenantScope, id: string): Promise<Project> {
    const row = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('projects').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!row) throw notFound();
    return toProject(row);
  }
}

export function toProject(r: Selectable<ProjectsTable>): Project {
  return {
    id: r.id,
    tenantId: r.tenant_id,
    companyId: r.company_id,
    slug: r.slug,
    name: r.name,
    description: r.description,
    status: r.status,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
