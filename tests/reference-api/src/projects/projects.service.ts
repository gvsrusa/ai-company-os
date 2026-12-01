import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { Project, ProjectCreate, ProjectPage, ProjectUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isForeignKeyViolation,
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
const objectiveNotFound = () =>
  new DomainError('not_found', 'The objective was not found in this company.');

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
    // ADR-0171: project creation in one company is serialized, so an onboarding "first project"
    // sees a teammate's project committed just before it rather than adding a second one.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`project-create:${companyId}`}, 0))`.execute(
      trx,
    );
    if (input.onlyIfFirst) {
      const existing = await trx
        .selectFrom('projects')
        .select('id')
        .where('company_id', '=', companyId)
        .limit(1)
        .executeTakeFirst();
      if (existing)
        throw new DomainError(
          'first_project_exists',
          'This company already has a project, perhaps created by a teammate while this form was open. Nothing was created.',
        );
    }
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
          objective_id: input.objectiveId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      // Composite FK (tenant, company, objective): another company's objective is "not found".
      if (isForeignKeyViolation(e)) throw objectiveNotFound();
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
      metadata: {
        companyId,
        slug: row.slug,
        name: row.name,
        status: row.status,
        objectiveId: row.objective_id,
      },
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

  /** Optimistic update (If-Match); the objective must belong to the project's company. */
  async update(
    ctx: ChangeContext,
    id: string,
    expected: number,
    input: ProjectUpdate,
  ): Promise<Project> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const changes: Partial<{
        name: string;
        description: string;
        status: Project['status'];
        objective_id: string | null;
      }> = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.description !== undefined) changes.description = input.description;
      if (input.status !== undefined) changes.status = input.status;
      if (input.objectiveId !== undefined) changes.objective_id = input.objectiveId;
      const current = await trx
        .selectFrom('projects')
        .select('version')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!current) throw notFound();
      if (current.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The project changed since you loaded it. Reload and retry.',
          { etag: `"${current.version}"` },
        );
      const row = await trx
        .updateTable('projects')
        .set(changes)
        .where('id', '=', id)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst()
        .catch((e: unknown) => {
          if (isForeignKeyViolation(e)) throw objectiveNotFound();
          throw e;
        });
      if (!row)
        throw new DomainError(
          'precondition_failed',
          'The project changed since you loaded it. Reload and retry.',
        );
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'project.updated',
        resourceType: 'project',
        resourceId: id,
        metadata: {
          changed: Object.keys(changes),
          ...input,
          fromVersion: expected,
          toVersion: row.version,
        },
        event: {
          type: 'ProjectUpdated',
          version: row.version,
          payload: { projectId: id, companyId: row.company_id, objectiveId: row.objective_id },
        },
      });
      return toProject(row);
    });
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
    objectiveId: r.objective_id,
    version: r.version,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}
