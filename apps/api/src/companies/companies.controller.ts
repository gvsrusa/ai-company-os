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
import type { Kysely } from 'kysely';
import {
  CompanyCreate,
  CompanyUpdate,
  ListQuery,
  type Company,
  type CompanyPage,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB, CURSORS } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { CursorCodec } from '../common/cursor.js';
import { CompaniesService } from './companies.service.js';

const scopeOf = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});

@Controller('v1')
export class CompaniesController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(CompaniesService) private readonly companies: CompaniesService,
  ) {}

  @Post('tenants/:tenantId/companies')
  @HttpCode(201)
  @RequireAction('company.create')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() raw: unknown,
  ) {
    const scope = scopeOf(req);
    const input = parse(CompanyCreate, raw);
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
        body: await this.companies.create(trx, { scope, correlationId: req.correlationId }, input),
      }),
    );
    return send(res, result);
  }

  @Get('tenants/:tenantId/companies')
  @RequireAction('company.read')
  async list(@Req() req: AppRequest, @Query() raw: unknown): Promise<CompanyPage> {
    const q = parse(ListQuery, raw);
    return this.companies.list(scopeOf(req), this.cursors, q.limit, q.cursor);
  }

  @Get('companies/:companyId')
  @RequireAction('company.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
  ): Promise<Company> {
    const c = await this.companies.get(scopeOf(req), uuidParam('companyId', id));
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Patch('companies/:companyId')
  @RequireAction('company.update')
  async update(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(CompanyUpdate, raw);
    const c = await this.companies.update(
      { scope: scopeOf(req), correlationId: req.correlationId },
      companyId,
      expected,
      input,
    );
    return send(res, { status: 200, body: c });
  }
}
