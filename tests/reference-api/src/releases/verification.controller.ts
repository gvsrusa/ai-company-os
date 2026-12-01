import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import {
  DeploymentCheckCreate,
  DeploymentVerificationLinkCreate,
  DeploymentVerificationLinkWithdraw,
} from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { DeploymentVerificationService } from './verification.service.js';

const scope = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});

/**
 * Post-release verification of a deployment (ADR-0064). Reading needs catalog.read; linking a
 * signal or change record, withdrawing a link and recording a check need signal.write (auditors read only). Every
 * route runs under tenant RLS: another tenant's deployment is 404.
 */
@Controller('v1/deployments/:deploymentId')
export class DeploymentVerificationController {
  constructor(
    @Inject(DeploymentVerificationService)
    private readonly verification: DeploymentVerificationService,
  ) {}

  @Get('verification')
  @RequireAction('catalog.read')
  get(@Req() req: AppRequest, @Param('deploymentId') id: string) {
    return this.verification.get(scope(req), uuidParam('deploymentId', id));
  }

  @Post('verification-links')
  @HttpCode(201)
  @RequireAction('signal.write')
  link(@Req() req: AppRequest, @Param('deploymentId') id: string, @Body() raw: unknown) {
    return this.verification.link(
      { scope: scope(req), correlationId: req.correlationId },
      uuidParam('deploymentId', id),
      parse(DeploymentVerificationLinkCreate, raw),
    );
  }

  /** Withdraws a wrong link (ADR-0068); it stays as history. 409 when already withdrawn. */
  @Post('verification-links/:linkId/withdraw')
  @HttpCode(201)
  @RequireAction('signal.write')
  withdraw(
    @Req() req: AppRequest,
    @Param('deploymentId') id: string,
    @Param('linkId') linkId: string,
    @Body() raw: unknown,
  ) {
    return this.verification.withdraw(
      { scope: scope(req), correlationId: req.correlationId },
      uuidParam('deploymentId', id),
      uuidParam('linkId', linkId),
      parse(DeploymentVerificationLinkWithdraw, raw),
    );
  }

  @Post('checks')
  @HttpCode(201)
  @RequireAction('signal.write')
  check(@Req() req: AppRequest, @Param('deploymentId') id: string, @Body() raw: unknown) {
    return this.verification.check(
      { scope: scope(req), correlationId: req.correlationId },
      uuidParam('deploymentId', id),
      parse(DeploymentCheckCreate, raw),
    );
  }
}
