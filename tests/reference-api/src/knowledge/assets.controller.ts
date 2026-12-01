import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { AssetGraphQuery, AssetRelationCreate, AssetType } from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { AssetGraphService, type Ctx } from './asset-graph.service.js';

/** Asset relationships: declared lineage and graph traversal (KNW-004). */
@Controller('v1')
export class AssetsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(AssetGraphService) private readonly graph: AssetGraphService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  @Post('companies/:companyId/asset-relations')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async declare(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = this.ctx(req);
    const input = parse(AssetRelationCreate, raw);
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: input,
      },
      async (trx) => ({
        status: 201,
        body: await this.graph.declare(trx, ctx, companyId, input),
      }),
    );
    return send(res, result);
  }

  @Get('assets/:assetType/:assetId/graph')
  @RequireAction('catalog.read')
  get(
    @Req() req: AppRequest,
    @Param('assetType') type: string,
    @Param('assetId') id: string,
    @Query() raw: unknown,
  ) {
    const ctx = this.ctx(req);
    const assetType = parse(AssetType, type);
    return this.graph.graph(
      ctx.scope,
      assetType,
      uuidParam('assetId', id),
      parse(AssetGraphQuery, raw),
    );
  }
}
