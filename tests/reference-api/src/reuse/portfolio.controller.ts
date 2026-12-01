import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import {
  CapabilityConsolidate,
  CapabilitySchedule,
  ConsumerMigrationComplete,
  ConsumerMigrationUpdate,
  InterfaceVersionDeprecate,
  InterfaceVersionRetire,
  MigrationPlanApprove,
  ReuseProposalCreate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { runIdempotent } from '../common/idempotency.js';
import { DB } from '../tokens.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { CapabilityService } from './capability.service.js';
import { LifecycleService } from './lifecycle.service.js';
import { PortfolioService } from './portfolio.service.js';

/**
 * Capability portfolio (CAP-012..015, LIF-008; ADR-0039): consolidation, provider scheduling and
 * queue, reuse candidates and proposals, version deprecation and retirement, migration plans.
 */
@Controller('v1')
export class PortfolioController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CapabilityService) private readonly cap: CapabilityService,
    @Inject(LifecycleService) private readonly lifecycle: LifecycleService,
    @Inject(PortfolioService) private readonly portfolio: PortfolioService,
  ) {}

  private ctx(req: AppRequest) {
    const t = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: t.tenantId },
      correlationId: req.correlationId,
      role: t.role,
    };
  }

  private tag<T extends { version: number }>(res: Response, body: T): T {
    return this.etag(res, body, body.version);
  }
  private etag<T>(res: Response, body: T, version: number): T {
    res.setHeader('ETag', etagFor(version));
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }

  // ------------------------------------------------------------ CAP-012 / CAP-013
  @Post('capability-requests/:requestId/consolidate')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async consolidate(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.cap.consolidate(
        this.ctx(req),
        uuidParam('requestId', id),
        expectedVersion(req.header('if-match')),
        parse(CapabilityConsolidate, raw),
      ),
    );
  }

  @Post('capability-requests/:requestId/schedule')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async schedule(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.cap.schedule(
        this.ctx(req),
        uuidParam('requestId', id),
        expectedVersion(req.header('if-match')),
        parse(CapabilitySchedule, raw),
      ),
    );
  }

  @Get('projects/:projectId/capability-queue')
  @RequireAction('catalog.read')
  queue(@Req() req: AppRequest, @Param('projectId') id: string) {
    return this.cap.queue(this.ctx(req).scope, uuidParam('projectId', id));
  }

  // ------------------------------------------------------------ CAP-014
  @Get('companies/:companyId/reuse-candidates')
  @RequireAction('catalog.read')
  candidates(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.portfolio.candidates(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Get('companies/:companyId/reuse-proposals')
  @RequireAction('catalog.read')
  proposals(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.portfolio.listProposals(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Post('companies/:companyId/reuse-proposals')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async propose(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const input = parse(ReuseProposalCreate, raw);
    const ctx = this.ctx(req);
    const r = await runIdempotent(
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
        body: await this.portfolio.propose(ctx, companyId, input, trx),
      }),
    );
    return send(res, r);
  }

  // ------------------------------------------------------------ CAP-015
  @Get('interface-versions/:versionId/migrations')
  @RequireAction('catalog.read')
  async migrations(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('versionId') id: string,
  ) {
    const v = await this.lifecycle.get(this.ctx(req).scope, uuidParam('versionId', id));
    return this.etag(res, v, v.lifecycleVersion);
  }

  @Post('interface-versions/:versionId/deprecate')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async deprecate(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('versionId') id: string,
    @Body() raw: unknown,
  ) {
    const v = await this.lifecycle.deprecate(
      this.ctx(req),
      uuidParam('versionId', id),
      expectedVersion(req.header('if-match')),
      parse(InterfaceVersionDeprecate, raw),
    );
    return this.etag(res, v, v.lifecycleVersion);
  }

  @Post('interface-versions/:versionId/retire')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async retire(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('versionId') id: string,
    @Body() raw: unknown,
  ) {
    const v = await this.lifecycle.retire(
      this.ctx(req),
      uuidParam('versionId', id),
      expectedVersion(req.header('if-match')),
      parse(InterfaceVersionRetire, raw).reason,
    );
    return this.etag(res, v, v.lifecycleVersion);
  }

  @Post('consumer-migrations/:migrationId/status')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async migrationStatus(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('migrationId') id: string,
    @Body() raw: unknown,
  ) {
    const migrationId = uuidParam('migrationId', id);
    const v = await this.lifecycle.updateMigration(
      this.ctx(req),
      migrationId,
      expectedVersion(req.header('if-match')),
      parse(ConsumerMigrationUpdate, raw),
    );
    // The ETag is the updated migration's version (If-Match for its next change).
    const m = v.migrations.find((x) => x.id === migrationId);
    return m ? this.etag(res, v, m.version) : v;
  }

  /** Completion form (ADR-0077): binds consumer, environment, replacement pin and evidence. */
  @Post('consumer-migrations/:migrationId/complete')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async completeMigration(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('migrationId') id: string,
    @Body() raw: unknown,
  ) {
    const migrationId = uuidParam('migrationId', id);
    const v = await this.lifecycle.complete(
      this.ctx(req),
      migrationId,
      expectedVersion(req.header('if-match')),
      parse(ConsumerMigrationComplete, raw),
    );
    const m = v.migrations.find((x) => x.id === migrationId);
    return m ? this.etag(res, v, m.version) : v;
  }

  // ------------------------------------------------------------ LIF-008
  @Get('change-proposals/:proposalId/migration-plan')
  @RequireAction('catalog.read')
  async plan(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('proposalId') id: string,
  ) {
    return this.tag(
      res,
      await this.lifecycle.migrationPlan(this.ctx(req).scope, uuidParam('proposalId', id)),
    );
  }

  @Post('change-proposals/:proposalId/approve-plan')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async approvePlan(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('proposalId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.lifecycle.approvePlan(
        this.ctx(req),
        uuidParam('proposalId', id),
        expectedVersion(req.header('if-match')),
        parse(MigrationPlanApprove, raw),
      ),
    );
  }
}
