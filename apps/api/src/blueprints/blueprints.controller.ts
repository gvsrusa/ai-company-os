import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { BlueprintApply, BlueprintCapture, BlueprintCreate } from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { runIdempotent } from '../common/idempotency.js';
import { send } from '../common/http.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { ActorCtx } from '../common/actor-tx.js';
import { BlueprintsService } from './blueprints.service.js';

const ctxOf = (req: AppRequest): ActorCtx => ({
  scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
  correlationId: req.correlationId,
});

/**
 * Company/department blueprints (ORG-006; ADR-0042). Capture and apply are owner/admin actions;
 * blueprints are readable and applicable across the companies of one tenant, never another.
 */
@Controller('v1')
export class BlueprintsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(BlueprintsService) private readonly blueprints: BlueprintsService,
  ) {}

  private idem<T extends Record<string, unknown>>(
    req: AppRequest,
    ctx: ActorCtx,
    body: unknown,
    fn: (
      trx: Parameters<Parameters<typeof withTenantTx>[2]>[0],
    ) => Promise<{ status: number; body: T }>,
  ) {
    return runIdempotent(
      this.db,
      (f) => withTenantTx(this.db, ctx.scope, f),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body,
      },
      fn,
    );
  }

  @Post('companies/:companyId/blueprints')
  @HttpCode(201)
  @RequireAction('blueprint.manage')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = ctxOf(req);
    const input = parse(BlueprintCreate, raw);
    return send(
      res,
      await this.idem(req, ctx, input, async (trx) => ({
        status: 201,
        body: await this.blueprints.create(trx, ctx, companyId, input),
      })),
    );
  }

  @Get('blueprints')
  @RequireAction('company.read')
  list(@Req() req: AppRequest) {
    return this.blueprints.list(ctxOf(req).scope);
  }

  @Get('blueprints/:blueprintId')
  @RequireAction('company.read')
  get(@Req() req: AppRequest, @Param('blueprintId') id: string) {
    return this.blueprints.get(ctxOf(req).scope, uuidParam('blueprintId', id));
  }

  @Post('companies/:companyId/blueprints/:blueprintId/versions')
  @HttpCode(201)
  @RequireAction('blueprint.manage')
  async capture(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') cid: string,
    @Param('blueprintId') bid: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', cid);
    const blueprintId = uuidParam('blueprintId', bid);
    const ctx = ctxOf(req);
    const input = parse(BlueprintCapture, raw ?? {});
    return send(
      res,
      await this.idem(req, ctx, input, async (trx) => ({
        status: 201,
        body: await this.blueprints.capture(trx, ctx, companyId, blueprintId),
      })),
    );
  }

  @Get('blueprint-versions/:versionId')
  @RequireAction('company.read')
  version(@Req() req: AppRequest, @Param('versionId') id: string) {
    return this.blueprints.version(ctxOf(req).scope, uuidParam('versionId', id));
  }

  /**
   * Dry run: the exact plan and its `planDigest`, nothing written. Otherwise (ADR-0154) the plan
   * is recomputed and applied in one transaction only if it is the confirmed `planDigest`.
   */
  @Post('companies/:companyId/apply-blueprint')
  @RequireAction('blueprint.manage')
  async apply(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = ctxOf(req);
    const input = parse(BlueprintApply, raw);
    return send(
      res,
      await this.idem(req, ctx, input, async (trx) => {
        const plan = await this.blueprints.apply(
          trx,
          ctx,
          companyId,
          input.versionId,
          input.dryRun,
          input.allowWeakerPolicies,
          input.planDigest,
        );
        return { status: !input.dryRun && plan.created > 0 ? 201 : 200, body: plan };
      }),
    );
  }
}
