import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import {
  ApplicationCreate,
  CatalogSearchQuery,
  DataAssetCreate,
  DepartmentCreate,
  DepartmentUpdate,
  DependencyDeclare,
  InterfaceCreate,
  InterfaceVersionPublish,
  ApplicationListQuery,
  ListQuery,
  ProductCreate,
  RepositoryRegister,
  ApplicationUpdate,
  InterfaceSourceUpdate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { CursorCodec } from '../common/cursor.js';
import { CatalogService, type Ctx } from './catalog.service.js';

/**
 * Application catalog (M2, SAD §8.2): departments, products, applications, repositories,
 * interfaces and immutable contract versions, data assets, declared dependencies, search.
 * Every route requires X-Tenant-Id (ADR-0017) and runs under tenant RLS.
 */
@Controller('v1')
export class CatalogController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(CatalogService) private readonly catalog: CatalogService,
  ) {}

  private scope(req: AppRequest) {
    return { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
  }

  /** Shared create flow: strict validation, idempotency, one transaction, audit inside. */
  private async create<S extends z.ZodType>(
    req: AppRequest,
    res: Response,
    raw: unknown,
    schema: S,
    run: (trx: Transaction<Schema>, ctx: Ctx, input: z.infer<S>) => Promise<object>,
  ) {
    const scope = this.scope(req);
    const input = parse(schema, raw);
    const ctx: Ctx = { scope, correlationId: req.correlationId };
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, scope, fn),
      {
        userId: scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: scope.tenantId,
        body: input,
      },
      async (trx) => ({
        status: 201,
        body: (await run(trx, ctx, input)) as Record<string, unknown>,
      }),
    );
    return send(res, result);
  }

  @Post('companies/:companyId/departments')
  @HttpCode(201)
  @RequireAction('catalog.write')
  createDepartment(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    return this.create(req, res, raw, DepartmentCreate, (trx, ctx, input) =>
      this.catalog.createDepartment(trx, ctx, companyId, input),
    );
  }

  @Get('companies/:companyId/departments')
  @RequireAction('catalog.read')
  listDepartments(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.catalog.listDepartments(this.scope(req), uuidParam('companyId', id));
  }

  @Patch('departments/:departmentId')
  @RequireAction('catalog.write')
  async updateDepartment(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('departmentId') id: string,
    @Body() raw: unknown,
  ) {
    const departmentId = uuidParam('departmentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(DepartmentUpdate, raw);
    const d = await this.catalog.updateDepartment(
      { scope: this.scope(req), correlationId: req.correlationId },
      departmentId,
      expected,
      input,
    );
    return send(res, { status: 200, body: d });
  }

  @Post('companies/:companyId/products')
  @HttpCode(201)
  @RequireAction('catalog.write')
  createProduct(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    return this.create(req, res, raw, ProductCreate, (trx, ctx, input) =>
      this.catalog.createProduct(trx, ctx, companyId, input),
    );
  }

  @Get('companies/:companyId/products')
  @RequireAction('catalog.read')
  listProducts(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    const q = parse(ListQuery, raw);
    return this.catalog.listProducts(
      this.scope(req),
      uuidParam('companyId', id),
      this.cursors,
      q.limit,
      q.cursor,
    );
  }

  @Get('products/:productId')
  @RequireAction('catalog.read')
  getProduct(@Req() req: AppRequest, @Param('productId') id: string) {
    return this.catalog.getProduct(this.scope(req), uuidParam('productId', id));
  }

  @Post('companies/:companyId/applications')
  @HttpCode(201)
  @RequireAction('catalog.write')
  createApplication(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    return this.create(req, res, raw, ApplicationCreate, (trx, ctx, input) =>
      this.catalog.createApplication(trx, ctx, companyId, input),
    );
  }

  @Get('companies/:companyId/applications')
  @RequireAction('catalog.read')
  listApplications(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    const q = parse(ApplicationListQuery, raw);
    return this.catalog.listApplications(
      this.scope(req),
      uuidParam('companyId', id),
      this.cursors,
      q.limit,
      q.cursor,
      q.project,
    );
  }

  @Get('applications/:applicationId')
  @RequireAction('catalog.read')
  getApplication(@Req() req: AppRequest, @Param('applicationId') id: string) {
    return this.catalog.getApplication(this.scope(req), uuidParam('applicationId', id));
  }

  @Patch('applications/:applicationId')
  @RequireAction('catalog.write')
  async updateApplication(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(ApplicationUpdate, raw);
    const a = await this.catalog.updateApplication(
      { scope: this.scope(req), correlationId: req.correlationId },
      applicationId,
      expected,
      input,
    );
    return send(res, { status: 200, body: a });
  }

  @Post('applications/:applicationId/repositories')
  @HttpCode(201)
  @RequireAction('catalog.write')
  registerRepository(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    return this.create(req, res, raw, RepositoryRegister, (trx, ctx, input) =>
      this.catalog.registerRepository(trx, ctx, applicationId, input),
    );
  }

  @Post('applications/:applicationId/interfaces')
  @HttpCode(201)
  @RequireAction('catalog.write')
  createInterface(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    return this.create(req, res, raw, InterfaceCreate, (trx, ctx, input) =>
      this.catalog.createInterface(trx, ctx, applicationId, input),
    );
  }

  @Post('applications/:applicationId/data-assets')
  @HttpCode(201)
  @RequireAction('catalog.write')
  createDataAsset(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    return this.create(req, res, raw, DataAssetCreate, (trx, ctx, input) =>
      this.catalog.createDataAsset(trx, ctx, applicationId, input),
    );
  }

  @Post('applications/:applicationId/dependencies')
  @HttpCode(201)
  @RequireAction('catalog.write')
  declareDependency(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    return this.create(req, res, raw, DependencyDeclare, (trx, ctx, input) =>
      this.catalog.declareDependency(trx, ctx, applicationId, input),
    );
  }

  @Get('interfaces/:interfaceId')
  @RequireAction('catalog.read')
  getInterface(@Req() req: AppRequest, @Param('interfaceId') id: string) {
    return this.catalog.getInterface(this.scope(req), uuidParam('interfaceId', id));
  }

  @Patch('interfaces/:interfaceId')
  @RequireAction('catalog.write')
  updateInterface(@Req() req: AppRequest, @Param('interfaceId') id: string, @Body() raw: unknown) {
    return this.catalog.updateInterfaceSource(
      { scope: this.scope(req), correlationId: req.correlationId },
      uuidParam('interfaceId', id),
      parse(InterfaceSourceUpdate, raw),
    );
  }

  @Post('interfaces/:interfaceId/versions')
  @HttpCode(201)
  @RequireAction('catalog.write')
  publishVersion(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('interfaceId') id: string,
    @Body() raw: unknown,
  ) {
    const interfaceId = uuidParam('interfaceId', id);
    return this.create(req, res, raw, InterfaceVersionPublish, (trx, ctx, input) =>
      this.catalog.publishVersion(trx, ctx, interfaceId, input),
    );
  }

  @Get('interface-versions/:versionId')
  @RequireAction('catalog.read')
  getVersion(@Req() req: AppRequest, @Param('versionId') id: string) {
    return this.catalog.getVersion(this.scope(req), uuidParam('versionId', id));
  }

  @Get('companies/:companyId/catalog/search')
  @RequireAction('catalog.read')
  search(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    const q = parse(CatalogSearchQuery, raw);
    return this.catalog.search(this.scope(req), uuidParam('companyId', id), q.q);
  }
}
