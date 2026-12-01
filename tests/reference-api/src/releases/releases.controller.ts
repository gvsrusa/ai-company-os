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
  DeploymentCompareQuery,
  DeploymentCreate,
  DeploymentQuery,
  DeploymentReport,
  DeploymentUpdate,
  ListQuery,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withServiceTx, withTenantTx, type DB as Schema } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { AcceptBuildToken } from '../identity/auth.guard.js';
import { ReleasesService } from './releases.service.js';
import { ReleaseCompareService } from './compare.service.js';
import type { ReleaseCtx } from './promotion.js';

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
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(ReleaseCompareService) private readonly comparer: ReleaseCompareService,
  ) {}

  /**
   * A member with catalog.write, or the application itself with its build token (scope
   * builds.write; ADR-0038 decision 4), which records builds of its own application only.
   */
  @Post('applications/:applicationId/builds')
  @HttpCode(201)
  @RequireAction('catalog.write')
  @AcceptBuildToken('builds.write')
  async recordBuild(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const svc = req.build;
    // The tenant guard resolved the tenant's service principal; never act without one.
    if (svc && !svc.principalId)
      throw new DomainError('unauthenticated', 'The build token could not be resolved.');
    const applicationId = uuidParam('applicationId', id);
    const input = parse(BuildCreate, raw);
    if (svc && svc.applicationId !== applicationId)
      throw new DomainError(
        'forbidden',
        'A build token records builds of its own application only.',
      );
    if (svc && input.source !== 'api')
      throw new DomainError('validation_failed', 'An application reports builds as source api.', {
        errors: [{ path: 'source', message: 'must be api for a build token' }],
      });
    const ctx: ReleaseCtx = svc
      ? {
          scope: { userId: svc.principalId, tenantId: svc.tenantId },
          correlationId: req.correlationId,
          service: {
            applicationId: svc.applicationId,
            credentialId: svc.credentialId,
            clientId: svc.clientId,
          },
        }
      : ctxOf(req);
    const result = await runIdempotent(
      this.db,
      svc
        ? (fn) => withServiceTx(this.db, svc.tenantId, (trx) => fn(trx))
        : (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: input,
        ...(svc && { keyScope: `application:${svc.applicationId}` }),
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

  /** ADR-0095: one build, so a search result for a build of any age opens that exact build. */
  @Get('builds/:buildId')
  @RequireAction('catalog.read')
  getBuild(@Req() req: AppRequest, @Param('buildId') id: string) {
    return this.releases.getBuild(scope(req), uuidParam('buildId', id));
  }

  @Post('repositories/:repositoryId/sync-builds')
  @HttpCode(200)
  @RequireAction('integration.manage')
  syncBuilds(@Req() req: AppRequest, @Param('repositoryId') id: string) {
    return this.releases.syncBuilds(ctxOf(req), uuidParam('repositoryId', id));
  }

  /**
   * ADR-0091: Load CI history of a recorded build or deployment — every GitHub Actions attempt of
   * its revision's runs, within a request budget; loading again resumes. Same permission as a
   * build sync (it uses the GitHub connection).
   */
  @Post('builds/:buildId/ci-history')
  @HttpCode(200)
  @RequireAction('integration.manage')
  loadBuildCiHistory(@Req() req: AppRequest, @Param('buildId') id: string) {
    return this.releases.loadCiHistory(ctxOf(req), { buildId: uuidParam('buildId', id) });
  }

  @Post('deployments/:deploymentId/ci-history')
  @HttpCode(200)
  @RequireAction('integration.manage')
  loadDeploymentCiHistory(@Req() req: AppRequest, @Param('deploymentId') id: string) {
    return this.releases.loadCiHistory(ctxOf(req), {
      deploymentId: uuidParam('deploymentId', id),
    });
  }

  @Get('applications/:applicationId/ci-history')
  @RequireAction('catalog.read')
  listCiHistory(@Req() req: AppRequest, @Param('applicationId') id: string) {
    return this.releases.listCiHistory(scope(req), uuidParam('applicationId', id));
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

  @Get('deployments/:deploymentId/restore-candidates')
  @RequireAction('catalog.read')
  restoreCandidates(@Req() req: AppRequest, @Param('deploymentId') id: string) {
    return this.releases.restoreCandidates(scope(req), uuidParam('deploymentId', id));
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

  /**
   * A member with catalog.write, or the deployed application itself with its build token (scope
   * deployments.report): its own `provider: none`, non-production deployments only.
   */
  @Post('deployments/:deploymentId/report')
  @HttpCode(200)
  @RequireAction('catalog.write')
  @AcceptBuildToken('deployments.report')
  async report(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
    @Body() raw: unknown,
  ) {
    const svc = req.build;
    if (svc && !svc.principalId)
      throw new DomainError('unauthenticated', 'The build token could not be resolved.');
    const deploymentId = uuidParam('deploymentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(DeploymentReport, raw);
    const d = svc
      ? await this.releases.reportAsService(
          svc,
          svc.environment,
          req.correlationId,
          deploymentId,
          expected,
          input,
        )
      : await this.releases.report(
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

  /** What a deployment contains that its base (default: the environment's live one) does not. */
  @Get('deployments/:deploymentId/compare')
  @RequireAction('catalog.read')
  compare(@Req() req: AppRequest, @Param('deploymentId') id: string, @Query() raw: unknown) {
    return this.comparer.compare(
      scope(req),
      uuidParam('deploymentId', id),
      parse(DeploymentCompareQuery, raw).baseDeploymentId,
    );
  }

  /** Staging and production release status per application of a company (Portfolio). */
  @Get('companies/:companyId/release-overview')
  @RequireAction('catalog.read')
  releaseOverview(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    const q = parse(ListQuery, raw);
    return this.releases.releaseOverview(
      scope(req),
      uuidParam('companyId', id),
      this.cursors,
      q.limit,
      q.cursor,
    );
  }
}
