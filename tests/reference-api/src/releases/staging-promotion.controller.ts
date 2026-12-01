import { Body, Controller, Get, Inject, Param, Post, Put, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { ApplicationReleasePolicyUpdate, StagingPromotionCreate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, send } from '../common/http.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { StagingPromotionService } from './staging-evidence.js';

const scope = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});
const ctxOf = (req: AppRequest) => ({ scope: scope(req), correlationId: req.correlationId });
/** If-Match for a release policy: `"0"` while none is stored. */
function policyVersion(header: string | undefined): number {
  if (header === undefined || header.trim() === '')
    throw new DomainError(
      'precondition_required',
      'If-Match with the current version ETag is required.',
    );
  const m = /^"(0|[1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

/**
 * Promotion of the exact artifact verified in staging, and the application release policy that
 * can require it (ADR-0085). Every route requires X-Tenant-Id and runs under tenant RLS: another
 * tenant's ids are 404.
 */
@Controller('v1')
export class StagingPromotionController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(StagingPromotionService) private readonly staging: StagingPromotionService,
  ) {}

  /**
   * "Promote this verified staging deployment": a production deployment request of exactly its
   * artifact, bound to it and its deciding check (201), or the one already requested from it,
   * re-bound to the current deciding check if that changed (200).
   */
  @Post('deployments/:deploymentId/promote-verified-staging')
  @RequireAction('catalog.write')
  async promoteVerified(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('deploymentId') id: string,
    @Body() raw: unknown,
  ) {
    const deploymentId = uuidParam('deploymentId', id);
    const input = parse(StagingPromotionCreate, raw ?? {});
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
      (trx) => this.staging.promoteVerified(trx, ctx, deploymentId),
    );
    return send(res, result);
  }

  @Get('applications/:applicationId/release-policy')
  @RequireAction('catalog.read')
  async policy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
  ) {
    const p = await this.staging.policy(scope(req), uuidParam('applicationId', id));
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  /** Owners and admins; If-Match is the stored version ("0" while none is stored). */
  @Put('applications/:applicationId/release-policy')
  @RequireAction('policy.manage')
  async putPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const applicationId = uuidParam('applicationId', id);
    const input = parse(ApplicationReleasePolicyUpdate, raw);
    const p = await this.staging.putPolicy(
      { ...ctxOf(req), role: requireTenant(req).role },
      applicationId,
      policyVersion(req.header('if-match')),
      input.requireVerifiedStaging,
    );
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }
}
