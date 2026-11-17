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
  BuildCreate,
  DeploymentAbandon,
  DeploymentCreate,
  DeploymentQuery,
  DeploymentReport,
  DeploymentUpdate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { ReleasesService } from './releases.service.js';

const scope = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});
const ctxOf = (req: AppRequest) => ({ scope: scope(req), correlationId: req.correlationId });

/**
 * Builds, deployments and the deployed-revision trace (LIF-009, OPS-003; ADR-0038). Every route
 * requires X-Tenant-Id (ADR-0017) and runs under tenant RLS: another tenant's ids are 404.
 */
@Controller('v1')
export class ReleasesController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ReleasesService) private readonly releases: ReleasesService,
  ) {}

  @Post('applications/:applicationId/builds')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async recordBuild(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    const input = parse(BuildCreate, raw);
    const ctx = ctxOf(req);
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
        body: await this.releases.recordBuild(trx, ctx, applicationId, input),
      }),
    );
    return send(res, result);
  }

  @Get('applications/:applicationId/builds')
  @RequireAction('catalog.read')
  listBuilds(@Req() req: AppRequest, @Param('applicationId') id: string) {
    return this.releases.listBuilds(scope(req), uuidParam('applicationId', id));
  }

  @Post('repositories/:repositoryId/sync-builds')
  @HttpCode(200)
  @RequireAction('integration.manage')
  syncBuilds(@Req() req: AppRequest, @Param('repositoryId') id: string) {
    return this.releases.syncBuilds(ctxOf(req), uuidParam('repositoryId', id));
  }

  @Post('applications/:applicationId/deployments')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async requestDeployment(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    const input = parse(DeploymentCreate, raw);
    const ctx = ctxOf(req);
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
        body: await this.releases.requestDeployment(trx, ctx, applicationId, input),
      }),
    );
    return send(res, result);
  }

  @Get('applications/:applicationId/deployments')
  @RequireAction('catalog.read')
  listDeployments(
    @Req() req: AppRequest,
    @Param('applicationId') id: string,
    @Query() raw: unknown,
  ) {
    return this.releases.listDeployments(
      scope(req),
      uuidParam('applicationId', id),
      parse(DeploymentQuery, raw),
    );
  }

  @Get('deployments/:deploymentId')
  @RequireAction('catalog.read')
  async getDeployment(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
  ) {
    const d = await this.releases.getDeployment(scope(req), uuidParam('deploymentId', id));
    res.setHeader('ETag', etagFor(d.version));
    return d;
  }

  @Patch('deployments/:deploymentId')
  @RequireAction('catalog.write')
  async updateDeployment(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
    @Body() raw: unknown,
  ) {
    const deploymentId = uuidParam('deploymentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(DeploymentUpdate, raw);
    const d = await this.releases.updateDeployment(ctxOf(req), deploymentId, expected, input);
    return send(res, { status: 200, body: d });
  }

  @Post('deployments/:deploymentId/promote')
  @HttpCode(200)
  @RequireAction('approval.decide')
  async promote(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
  ) {
    const deploymentId = uuidParam('deploymentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const d = await this.releases.promote(
      { ...ctxOf(req), role: requireTenant(req).role },
      deploymentId,
      expected,
    );
    return send(res, { status: 200, body: d });
  }

  @Post('deployments/:deploymentId/report')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async report(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
    @Body() raw: unknown,
  ) {
    const deploymentId = uuidParam('deploymentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(DeploymentReport, raw);
    const d = await this.releases.report(
      { ...ctxOf(req), role: requireTenant(req).role },
      deploymentId,
      expected,
      input,
    );
    return send(res, { status: 200, body: d });
  }

  @Post('deployments/:deploymentId/abandon')
  @HttpCode(200)
  @RequireAction('approval.decide')
  async abandon(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
    @Body() raw: unknown,
  ) {
    const deploymentId = uuidParam('deploymentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(DeploymentAbandon, raw);
    const d = await this.releases.abandon(
      { ...ctxOf(req), role: requireTenant(req).role },
      deploymentId,
      expected,
      input.reason,
    );
    return send(res, { status: 200, body: d });
  }

  @Post('deployments/:deploymentId/refresh')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async refresh(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
  ) {
    const d = await this.releases.refresh(ctxOf(req), uuidParam('deploymentId', id));
    return send(res, { status: 200, body: d });
  }

  @Get('deployments/:deploymentId/trace')
  @RequireAction('catalog.read')
  trace(@Req() req: AppRequest, @Param('deploymentId') id: string) {
    return this.releases.trace(scope(req), uuidParam('deploymentId', id));
  }
}
