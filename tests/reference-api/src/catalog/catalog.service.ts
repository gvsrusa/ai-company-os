import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ApplicationCreate,
  ApplicationDetail,
  ApplicationUpdate,
  CatalogSearchResult,
  DataAssetCreate,
  DepartmentCreate,
  DepartmentUpdate,
  DependencyDeclare,
  InterfaceCreate,
  InterfaceDetail,
  InterfaceSourceUpdate,
  InterfaceVersionDetail,
  InterfaceVersionPublish,
  ProductCreate,
  RepositoryRegister,
} from '@aicos/contracts';
import { contractDigest, PROTOCOL_LABEL, validateContract } from '@aicos/application-catalog';
import { DomainError } from '@aicos/domain';
import {
  searchCatalog,
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { parseLocalRepositoryUrl } from '@aicos/integrations';
import { DB, ENV } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import { assertActiveMember, cycle } from '../common/members.js';
import { ImpactService } from '../reuse/impact.service.js';
import { CapabilityService } from '../reuse/capability.service.js';
import { openMigrations } from '../reuse/lifecycle.service.js';
import { AssetGraphService } from '../knowledge/asset-graph.service.js';
import { KnowledgeIngestService } from '../knowledge/knowledge-ingest.service.js';
import type { CursorCodec } from '../common/cursor.js';
import {
  toApplication,
  toDataAsset,
  toDepartment,
  toEdge,
  toInterface,
  toInterfaceVersion,
  toProduct,
  toRepository,
  type EdgeRow,
} from './catalog.mappers.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const conflict = (detail: string) => new DomainError('conflict', detail);
/** A taken slug: a 409 that also names the field, so the form can mark "URL name". */
const slugTaken = (detail: string) =>
  new DomainError('conflict', detail, {
    errors: [{ path: 'slug', message: 'This URL name is already taken. Choose another.' }],
  });

/** Maps constraint failures to stable API errors; FK failures mean a referenced id is not visible. */
async function guarded<T>(
  fn: () => Promise<T>,
  onUnique: string | DomainError,
  onFk = 'A referenced resource was not found in this company.',
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (isUniqueViolation(e)) throw onUnique instanceof DomainError ? onUnique : conflict(onUnique);
    if (isForeignKeyViolation(e)) throw new DomainError('not_found', onFk);
    throw e;
  }
}

@Injectable()
export class CatalogService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ImpactService) private readonly impact: ImpactService,
    @Inject(CapabilityService) private readonly capability: CapabilityService,
    @Inject(AssetGraphService) private readonly assets: AssetGraphService,
    @Inject(KnowledgeIngestService) private readonly ingest: KnowledgeIngestService,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private async company(trx: Trx, companyId: string): Promise<void> {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
  }

  private async app(trx: Trx, id: string) {
    const a = await trx
      .selectFrom('applications')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound();
    return a;
  }

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload },
    });
  }

  // ------------------------------------------------------------- departments
  async createDepartment(
    trx: Trx,
    ctx: Ctx,
    companyId: string,
    input: In<typeof DepartmentCreate>,
  ) {
    await this.company(trx, companyId);
    if (input.managerUserId) await assertActiveMember(trx, input.managerUserId, 'managerUserId');
    const row = await guarded(
      () =>
        trx
          .insertInto('departments')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            slug: input.slug,
            name: input.name,
            parent_department_id: input.parentDepartmentId,
            manager_user_id: input.managerUserId,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      slugTaken('A department with this URL name already exists in the company.'),
      'The parent department was not found in this company.',
    );
    await this.audit(
      trx,
      ctx,
      'department.created',
      'department',
      row.id,
      {
        slug: row.slug,
        parentDepartmentId: row.parent_department_id,
        managerUserId: row.manager_user_id,
      },
      'DepartmentCreated',
      { departmentId: row.id, companyId },
    );
    return toDepartment(row);
  }

  /** Optimistic update of name, parent (same company, acyclic) and manager (ORG-002). */
  async updateDepartment(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof DepartmentUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await trx
        .selectFrom('departments')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!cur) throw notFound();
      if (cur.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The department changed since you loaded it. Reload and retry.',
          { etag: `"${cur.version}"` },
        );
      if (input.managerUserId) await assertActiveMember(trx, input.managerUserId, 'managerUserId');
      if (input.parentDepartmentId === id) throw cycle('department hierarchy');
      const changes: {
        name?: string;
        parent_department_id?: string | null;
        manager_user_id?: string | null;
      } = {};
      if (input.name !== undefined) changes.name = input.name;
      if (input.parentDepartmentId !== undefined)
        changes.parent_department_id = input.parentDepartmentId;
      if (input.managerUserId !== undefined) changes.manager_user_id = input.managerUserId;
      let row;
      try {
        row = await trx
          .updateTable('departments')
          .set(changes)
          .where('id', '=', id)
          .where('version', '=', expected)
          .returningAll()
          .executeTakeFirst();
      } catch (e) {
        if (isCheckViolation(e)) throw cycle('department hierarchy');
        if (isForeignKeyViolation(e))
          throw new DomainError(
            'not_found',
            'The parent department was not found in this company.',
          );
        throw e;
      }
      if (!row)
        throw new DomainError(
          'precondition_failed',
          'The department changed since you loaded it. Reload and retry.',
        );
      await this.audit(
        trx,
        ctx,
        'department.updated',
        'department',
        id,
        { changed: Object.keys(changes), ...input, fromVersion: expected, toVersion: row.version },
        'DepartmentUpdated',
        { departmentId: id, companyId: row.company_id, version: row.version },
      );
      return toDepartment(row);
    });
  }

  // ponytail: departments are few per company; unpaginated with a hard cap of 500.
  async listDepartments(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const rows = await trx
        .selectFrom('departments')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('name')
        .limit(500)
        .execute();
      return { items: rows.map(toDepartment) };
    });
  }

  // ------------------------------------------------------------- products
  async createProduct(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof ProductCreate>) {
    await this.company(trx, companyId);
    const row = await guarded(
      () =>
        trx
          .insertInto('products')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            slug: input.slug,
            name: input.name,
            description: input.description,
            owner_department_id: input.ownerDepartmentId,
            lifecycle: input.lifecycle,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      slugTaken('A product with this URL name already exists in the company.'),
      'The owner department was not found in this company.',
    );
    await this.audit(
      trx,
      ctx,
      'product.created',
      'product',
      row.id,
      { slug: row.slug, name: row.name },
      'ProductCreated',
      { productId: row.id, companyId },
    );
    return toProduct(row);
  }

  async listProducts(
    scope: TenantScope,
    companyId: string,
    cursors: CursorCodec,
    limit: number,
    cursor?: string,
  ) {
    const listScope = `products:${scope.tenantId}:${companyId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      let q = trx
        .selectFrom('products')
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
      items: page.map(toProduct),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  async getProduct(scope: TenantScope, id: string) {
    const row = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('products').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!row) throw notFound();
    return toProduct(row);
  }

  // ------------------------------------------------------------- applications
  async createApplication(
    trx: Trx,
    ctx: Ctx,
    companyId: string,
    input: In<typeof ApplicationCreate>,
  ) {
    await this.company(trx, companyId);
    const row = await guarded(
      () =>
        trx
          .insertInto('applications')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: companyId,
            product_id: input.productId,
            owning_project_id: input.owningProjectId,
            owning_department_id: input.owningDepartmentId,
            slug: input.slug,
            name: input.name,
            description: input.description,
            lifecycle_state: input.lifecycleState,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      slugTaken('An application with this URL name already exists in the company.'),
      'The product, owning project or department was not found in this company.',
    );
    await this.assets.derive(trx, ctx, {
      companyId,
      fromType: 'product',
      fromId: row.product_id,
      relation: 'contains',
      toType: 'application',
      toId: row.id,
    });
    await this.audit(
      trx,
      ctx,
      'application.created',
      'application',
      row.id,
      { slug: row.slug, productId: row.product_id, owningProjectId: row.owning_project_id },
      'ApplicationCreated',
      { applicationId: row.id, companyId },
    );
    return toApplication(row);
  }

  async listApplications(
    scope: TenantScope,
    companyId: string,
    cursors: CursorCodec,
    limit: number,
    cursor?: string,
    /** ADR-0158: only the applications this project owns. */
    projectId?: string,
  ) {
    const listScope = `applications:${scope.tenantId}:${companyId}${projectId ? `:${projectId}` : ''}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      let q = trx
        .selectFrom('applications')
        .selectAll()
        .select(sql<string>`created_at::text`.as('cursor_ts'))
        .where('company_id', '=', companyId);
      if (projectId) q = q.where('owning_project_id', '=', projectId);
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
      items: page.map(toApplication),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  private edges(trx: Trx) {
    return trx
      .selectFrom('dependency_edges as e')
      .innerJoin('applications as c', 'c.id', 'e.consumer_application_id')
      .innerJoin('applications as p', 'p.id', 'e.provider_application_id')
      .innerJoin('interface_versions as v', 'v.id', 'e.interface_version_id')
      .innerJoin('interfaces as i', 'i.id', 'v.interface_id')
      .select([
        'e.id',
        'e.consumer_application_id',
        'c.name as consumer_name',
        'e.provider_application_id',
        'p.name as provider_name',
        'i.id as interface_id',
        'i.name as interface_name',
        'e.interface_version_id',
        'v.semantic_version',
        'e.environment',
        'e.provenance',
        'e.verified_at',
        'e.evidence_id',
        'e.created_at',
      ])
      .where('e.retired_at', 'is', null)
      .orderBy('e.created_at');
  }

  async getApplication(scope: TenantScope, id: string): Promise<In<typeof ApplicationDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const a = await this.app(trx, id);
      const [product, project, dept, repos, ifaces, versions, assets, consumes, consumedBy] =
        await Promise.all([
          trx
            .selectFrom('products')
            .select(['id', 'name'])
            .where('id', '=', a.product_id)
            .executeTakeFirstOrThrow(),
          trx
            .selectFrom('projects')
            .select(['id', 'name'])
            .where('id', '=', a.owning_project_id)
            .executeTakeFirstOrThrow(),
          a.owning_department_id
            ? trx
                .selectFrom('departments')
                .select(['id', 'name'])
                .where('id', '=', a.owning_department_id)
                .executeTakeFirst()
            : Promise.resolve(undefined),
          trx
            .selectFrom('repositories')
            .selectAll()
            .where('application_id', '=', id)
            .orderBy('created_at')
            .execute(),
          trx
            .selectFrom('interfaces')
            .selectAll()
            .where('application_id', '=', id)
            .orderBy('name')
            .execute(),
          trx
            .selectFrom('interface_versions')
            .select([
              'id',
              'tenant_id',
              'company_id',
              'application_id',
              'interface_id',
              'semantic_version',
              'contract_digest',
              'operations',
              'environments',
              'required_scopes',
              'published_by',
              'published_at',
              'lifecycle',
              'deprecated_at',
              'sunset_date',
              'replacement_version_id',
              'retired_at',
              'lifecycle_version',
            ])
            .where('application_id', '=', id)
            .orderBy('published_at', 'desc')
            .execute(),
          trx
            .selectFrom('data_assets')
            .selectAll()
            .where('owning_application_id', '=', id)
            .orderBy('name')
            .execute(),
          this.edges(trx).where('e.consumer_application_id', '=', id).execute(),
          this.edges(trx).where('e.provider_application_id', '=', id).execute(),
        ]);
      return {
        application: toApplication(a),
        product,
        owningProject: project,
        owningDepartment: dept ?? null,
        repositories: repos.map(toRepository),
        interfaces: ifaces.map((i) => ({
          ...toInterface(i),
          versions: versions.filter((v) => v.interface_id === i.id).map(toInterfaceVersion),
        })),
        dataAssets: assets.map(toDataAsset),
        consumes: (consumes as EdgeRow[]).map(toEdge),
        consumedBy: (consumedBy as EdgeRow[]).map(toEdge),
      };
    });
  }

  // ------------------------------------------------------------- repositories
  async registerRepository(
    trx: Trx,
    ctx: Ctx,
    applicationId: string,
    input: In<typeof RepositoryRegister>,
  ) {
    const a = await this.app(trx, applicationId);
    let source: { provider: 'github' | 'local_git'; owner: string; repo: string; uri: string };
    if (input.url.startsWith('file://')) {
      // Local git repositories (ADR-0037): only where the deployment allows them, and only
      // <LOCAL_GIT_ROOT>/<owner>/<name>; nothing else on the host is addressable.
      if (!this.env.LOCAL_GIT_ALLOWED || !this.env.LOCAL_GIT_ROOT)
        throw new DomainError(
          'validation_failed',
          'Local git repositories are disabled on this deployment.',
          { errors: [{ path: 'url', message: 'file:// repositories are not allowed here' }] },
        );
      const local = parseLocalRepositoryUrl(input.url, this.env.LOCAL_GIT_ROOT);
      if (!local)
        throw new DomainError(
          'validation_failed',
          'Local repositories must be file://<LOCAL_GIT_ROOT>/<owner>/<name>.',
          { errors: [{ path: 'url', message: 'not a repository under the local git root' }] },
        );
      source = {
        provider: 'local_git',
        owner: local.owner,
        repo: local.name,
        uri: `file://${this.env.LOCAL_GIT_ROOT.replace(/\/+$/, '')}/${local.owner}/${local.name}`,
      };
    } else {
      const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(input.url);
      if (!m?.[1] || !m[2])
        throw new DomainError(
          'validation_failed',
          'Repository URL is not a GitHub repository URL.',
        );
      source = {
        provider: 'github',
        owner: m[1],
        repo: m[2],
        uri: `https://github.com/${m[1]}/${m[2]}`,
      };
    }
    const [owner, repo] = [source.owner, source.repo];
    const row = await guarded(
      () =>
        trx
          .insertInto('repositories')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: a.company_id,
            application_id: applicationId,
            provider: source.provider,
            owner_name: owner,
            repo_name: repo,
            // Manual registration: nothing has checked the provider yet, so nothing is claimed (LIF-002).
            source_system: 'manual',
            source_uri: source.uri,
            created_by: ctx.scope.userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      'This repository is already registered in the tenant.',
    );
    await this.assets.derive(trx, ctx, {
      companyId: row.company_id,
      fromType: 'application',
      fromId: applicationId,
      relation: 'contains',
      toType: 'repository',
      toId: row.id,
    });
    await this.audit(
      trx,
      ctx,
      'repository.registered',
      'repository',
      row.id,
      { sourceUri: row.source_uri, applicationId },
      'RepositoryRegistered',
      { repositoryId: row.id, applicationId },
    );
    return toRepository(row);
  }

  // ------------------------------------------------------------- interfaces
  /**
   * Records where an interface's contract lives in source (LIF-010), or clears it. The
   * repository must be registered in the interface's company. Interfaces are not versioned rows.
   */
  async updateInterfaceSource(
    ctx: Ctx,
    interfaceId: string,
    input: In<typeof InterfaceSourceUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const i = await trx
        .selectFrom('interfaces')
        .selectAll()
        .where('id', '=', interfaceId)
        .forUpdate()
        .executeTakeFirst();
      if (!i) throw notFound();
      if (input.sourceRepositoryId) {
        const r = await trx
          .selectFrom('repositories')
          .select(['id', 'company_id'])
          .where('id', '=', input.sourceRepositoryId)
          .executeTakeFirst();
        if (!r || r.company_id !== i.company_id)
          throw new DomainError('not_found', 'The repository was not found in this company.');
      }
      const row = await trx
        .updateTable('interfaces')
        .set({ source_repository_id: input.sourceRepositoryId, source_path: input.sourcePath })
        .where('id', '=', interfaceId)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'interface.source_updated',
        'interface',
        interfaceId,
        { from: { repositoryId: i.source_repository_id, path: i.source_path }, to: input },
        'InterfaceSourceUpdated',
        { interfaceId, ...input },
      );
      return toInterface(row);
    });
  }

  /**
   * Lifecycle change of an application (If-Match). Forward only (planned → development → live →
   * deprecated → retired), retired is terminal: 409 otherwise, and a database trigger enforces
   * the same. Reconciliation then reports dependencies on its versions as stale (ADR-0037).
   */
  async updateApplication(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof ApplicationUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const cur = await this.app(trx, id);
      if (cur.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The application changed since you loaded it. Reload and retry.',
          { etag: `"${cur.version}"` },
        );
      const order = ['planned', 'development', 'live', 'deprecated', 'retired'];
      if (
        input.lifecycleState !== cur.lifecycle_state &&
        (cur.lifecycle_state === 'retired' ||
          order.indexOf(input.lifecycleState) < order.indexOf(cur.lifecycle_state))
      )
        throw new DomainError(
          'conflict',
          `An application's lifecycle only moves forward; ${cur.lifecycle_state} cannot become ${input.lifecycleState}.`,
        );
      const row = await trx
        .updateTable('applications')
        .set({ lifecycle_state: input.lifecycleState })
        .where('id', '=', id)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst();
      if (!row)
        throw new DomainError(
          'precondition_failed',
          'The application changed since you loaded it. Reload and retry.',
        );
      await this.audit(
        trx,
        ctx,
        'application.updated',
        'application',
        id,
        { lifecycleState: { from: cur.lifecycle_state, to: row.lifecycle_state } },
        'ApplicationUpdated',
        { applicationId: id, lifecycleState: row.lifecycle_state },
      );
      return toApplication(row);
    });
  }

  async createInterface(
    trx: Trx,
    ctx: Ctx,
    applicationId: string,
    input: In<typeof InterfaceCreate>,
  ) {
    const a = await this.app(trx, applicationId);
    const row = await guarded(
      () =>
        trx
          .insertInto('interfaces')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: a.company_id,
            application_id: applicationId,
            slug: input.slug,
            name: input.name,
            description: input.description,
            classification: input.classification,
            protocol: input.protocol,
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      slugTaken('An interface with this URL name already exists for the application.'),
    );
    await this.assets.derive(trx, ctx, {
      companyId: row.company_id,
      fromType: 'application',
      fromId: applicationId,
      relation: 'produces',
      toType: 'interface',
      toId: row.id,
    });
    await this.audit(
      trx,
      ctx,
      'interface.created',
      'interface',
      row.id,
      { slug: row.slug, applicationId, protocol: row.protocol },
      'InterfaceCreated',
      { interfaceId: row.id, applicationId, protocol: row.protocol },
    );
    return toInterface(row);
  }

  async getInterface(scope: TenantScope, id: string): Promise<In<typeof InterfaceDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const i = await trx
        .selectFrom('interfaces')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!i) throw notFound();
      const app = await this.app(trx, i.application_id);
      const versions = await trx
        .selectFrom('interface_versions')
        .select([
          'id',
          'tenant_id',
          'company_id',
          'application_id',
          'interface_id',
          'semantic_version',
          'contract_digest',
          'operations',
          'environments',
          'required_scopes',
          'published_by',
          'published_at',
          'lifecycle',
          'deprecated_at',
          'sunset_date',
          'replacement_version_id',
          'retired_at',
          'lifecycle_version',
        ])
        .where('interface_id', '=', id)
        .orderBy('published_at', 'desc')
        .execute();
      return {
        ...toInterface(i),
        applicationName: app.name,
        versions: versions.map(toInterfaceVersion),
      };
    });
  }

  /** Validates, content-addresses and immutably records a contract version with evidence (LIF-004). */
  async publishVersion(
    trx: Trx,
    ctx: Ctx,
    interfaceId: string,
    input: In<typeof InterfaceVersionPublish>,
  ) {
    const i = await trx
      .selectFrom('interfaces')
      .selectAll()
      .where('id', '=', interfaceId)
      .executeTakeFirst();
    if (!i) throw notFound();
    // Validated under the interface's own (immutable) protocol (LIF-011, ADR-0044).
    const check = await validateContract(i.protocol, input.contract);
    if (!check.ok) {
      throw new DomainError(
        'validation_failed',
        `The contract is not a valid, self-contained ${PROTOCOL_LABEL[i.protocol]}.`,
        {
          errors: check.errors.map((message) => ({ path: 'contract', message })),
        },
      );
    }
    const digest = contractDigest(input.contract);
    // Concurrent publications and consumer pin changes wait until this one commits (ADR-0070).
    await this.impact.lockForPublication(trx, interfaceId);
    const same = await trx
      .selectFrom('interface_versions')
      .select('semantic_version')
      .where('interface_id', '=', interfaceId)
      .where('contract_digest', '=', digest)
      .executeTakeFirst();
    if (same)
      throw conflict(
        `This exact contract is already published as version ${same.semantic_version}.`,
      );
    // Release gate (SAD §13.3, ADR-0070): breaking/unknown across pinned versions needs an
    // independently approved change proposal whose evidence still holds.
    const proposalId = await this.impact.gate(
      trx,
      interfaceId,
      input.contract,
      input.changeProposalId,
    );
    const row = await guarded(
      () =>
        trx
          .insertInto('interface_versions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: i.company_id,
            application_id: i.application_id,
            interface_id: interfaceId,
            semantic_version: input.semanticVersion,
            contract_digest: digest,
            contract: JSON.stringify(input.contract),
            operations: JSON.stringify(check.operations),
            environments: input.environments,
            required_scopes: input.requiredScopes,
            published_by: ctx.scope.userId,
          })
          .returning([
            'id',
            'tenant_id',
            'company_id',
            'application_id',
            'interface_id',
            'semantic_version',
            'contract_digest',
            'operations',
            'environments',
            'required_scopes',
            'published_by',
            'published_at',
            'lifecycle',
            'deprecated_at',
            'sunset_date',
            'replacement_version_id',
            'retired_at',
            'lifecycle_version',
          ])
          .executeTakeFirstOrThrow(),
      `Version ${input.semanticVersion} is already published for this interface.`,
    );
    const evidence = await trx
      .insertInto('evidence_records')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: i.company_id,
        subject_type: 'interface_version',
        subject_id: row.id,
        evidence_type: 'contract_snapshot',
        origin: 'api:publish',
        content_sha256: digest,
        summary: JSON.stringify({
          protocol: check.protocol,
          specVersion: check.specVersion,
          title: check.title,
          operationCount: check.operations.length,
        }),
        verifier_id: ctx.scope.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (proposalId) await this.impact.markPublished(trx, proposalId, interfaceId, row.id);
    await this.capability.invalidateForNewVersion(trx, ctx, interfaceId, row.id);
    // KNW-005/KNW-010: an API-spec fact that supersedes earlier versions' facts. A failure is
    // recorded and never fails the publication.
    await this.ingest.versionPublished(trx, ctx, i, row, check.operations, evidence.id);
    await this.audit(
      trx,
      ctx,
      'interface_version.published',
      'interface_version',
      row.id,
      { interfaceId, semanticVersion: row.semantic_version, digest },
      'InterfaceVersionPublished',
      {
        interfaceVersionId: row.id,
        interfaceId,
        applicationId: i.application_id,
        semanticVersion: row.semantic_version,
        contractDigest: digest,
      },
    );
    return toInterfaceVersion(row);
  }

  async getVersion(scope: TenantScope, id: string): Promise<In<typeof InterfaceVersionDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const v = await trx
        .selectFrom('interface_versions')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!v) throw notFound();
      const evidence = await trx
        .selectFrom('evidence_records')
        .select('id')
        .where('subject_type', '=', 'interface_version')
        .where('subject_id', '=', id)
        .orderBy('created_at')
        .execute();
      return {
        ...toInterfaceVersion(v),
        contract: v.contract as Record<string, unknown>,
        evidenceIds: evidence.map((e) => e.id),
      };
    });
  }

  // ------------------------------------------------------------- data assets
  async createDataAsset(
    trx: Trx,
    ctx: Ctx,
    applicationId: string,
    input: In<typeof DataAssetCreate>,
  ) {
    const a = await this.app(trx, applicationId);
    const row = await guarded(
      () =>
        trx
          .insertInto('data_assets')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: a.company_id,
            owning_application_id: applicationId,
            slug: input.slug,
            name: input.name,
            description: input.description,
            schema_ref: input.schemaRef,
            classification: input.classification,
            supported_access_methods: [...new Set(input.supportedAccessMethods)],
          })
          .returningAll()
          .executeTakeFirstOrThrow(),
      slugTaken('A data asset with this URL name already exists for the application.'),
    );
    await this.assets.derive(trx, ctx, {
      companyId: row.company_id,
      fromType: 'application',
      fromId: applicationId,
      relation: 'produces',
      toType: 'data_asset',
      toId: row.id,
    });
    await this.audit(
      trx,
      ctx,
      'data_asset.created',
      'data_asset',
      row.id,
      { slug: row.slug, applicationId, classification: row.classification },
      'DataAssetCreated',
      { dataAssetId: row.id, applicationId },
    );
    return toDataAsset(row);
  }

  // ------------------------------------------------------------- dependencies
  /**
   * Records a *declared* consumer→provider edge with a declaration evidence record. Declared
   * edges count as known consumers for impact analysis; verification (contract/code/runtime)
   * arrives with M5 and is never inferred here.
   */
  async declareDependency(
    trx: Trx,
    ctx: Ctx,
    consumerId: string,
    input: In<typeof DependencyDeclare>,
  ) {
    const consumer = await this.app(trx, consumerId);
    const v = await trx
      .selectFrom('interface_versions')
      .select(['id', 'application_id', 'company_id', 'environments', 'interface_id', 'lifecycle'])
      .where('id', '=', input.interfaceVersionId)
      .forShare()
      .executeTakeFirst();
    if (!v) throw notFound();
    // CAP-015: a retired version takes no new consumers (also refused by the database).
    if (v.lifecycle === 'retired')
      throw conflict('This interface version is retired; depend on a supported version instead.');
    if (v.application_id === consumerId)
      throw new DomainError(
        'validation_failed',
        'An application cannot depend on its own interface.',
        { errors: [{ path: 'interfaceVersionId', message: 'self-dependency' }] },
      );
    if (v.company_id !== consumer.company_id)
      throw conflict(
        'Cross-company dependencies need an inter-company authorization model (not available yet).',
      );
    if (!v.environments.includes(input.environment)) {
      throw new DomainError(
        'validation_failed',
        `This version is not published for ${input.environment}.`,
        { errors: [{ path: 'environment', message: `available: ${v.environments.join(', ')}` }] },
      );
    }
    const edgeId = randomUUID();
    const evidence = await trx
      .insertInto('evidence_records')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: consumer.company_id,
        subject_type: 'dependency_edge',
        subject_id: edgeId,
        evidence_type: 'declaration',
        origin: 'api:declare',
        summary: JSON.stringify({
          declaredBy: ctx.scope.userId,
          interfaceVersionId: v.id,
          environment: input.environment,
        }),
        verifier_id: ctx.scope.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    const edge = await guarded(
      () =>
        trx
          .insertInto('dependency_edges')
          .values({
            id: edgeId,
            tenant_id: ctx.scope.tenantId,
            company_id: consumer.company_id,
            consumer_application_id: consumerId,
            provider_application_id: v.application_id,
            interface_version_id: v.id,
            environment: input.environment,
            provenance: 'declared',
            evidence_id: evidence.id,
            verified_at: null,
            created_by: ctx.scope.userId,
          })
          .returning('id')
          .executeTakeFirstOrThrow(),
      'This dependency is already recorded.',
    );
    // CAP-015: a new consumer of a deprecated version gets its migration right away.
    if (v.lifecycle === 'deprecated')
      await openMigrations(
        trx,
        ctx.scope,
        v.id,
        [edge.id],
        'The dependency was declared after the version was deprecated.',
      );
    // Declared consumption of any version is consumption of the interface (KNW-004).
    await this.assets.derive(trx, ctx, {
      companyId: consumer.company_id,
      fromType: 'application',
      fromId: consumerId,
      relation: 'consumes',
      toType: 'interface',
      toId: v.interface_id,
      evidenceId: evidence.id,
    });
    await this.audit(
      trx,
      ctx,
      'dependency.declared',
      'dependency_edge',
      edge.id,
      {
        consumerId,
        providerId: v.application_id,
        interfaceVersionId: v.id,
        environment: input.environment,
      },
      'DependencyDeclared',
      {
        edgeId: edge.id,
        consumerApplicationId: consumerId,
        providerApplicationId: v.application_id,
        interfaceVersionId: v.id,
      },
    );
    const row = await this.edges(trx).where('e.id', '=', edge.id).executeTakeFirstOrThrow();
    return toEdge(row as EdgeRow);
  }

  // ------------------------------------------------------------- search
  /**
   * Tenant- and company-scoped discovery over registered applications, interfaces, operations
   * (path, operationId, summary) and data assets. Never claims global absence (coverage note).
   */
  async search(
    scope: TenantScope,
    companyId: string,
    q: string,
  ): Promise<In<typeof CatalogSearchResult>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      return { ...(await searchCatalog(trx, companyId, q)), coverage: 'registered_only' as const };
    });
  }
}
