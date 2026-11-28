import { Body, Controller, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { DeploymentCheckRemediationCreate, DeploymentCheckRollbackCreate } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { DeploymentRecoveryService } from './recovery.service.js';

const ctxOf = (req: AppRequest) => ({
  scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
  correlationId: req.correlationId,
  role: requireTenant(req).role,
});

/**
 * Recovery from a failed post-release check (ADR-0076). Both actions need signal.write (as
 * recording a check does); a rollback request also needs catalog.write. They answer only the
 * deciding failed check of a live deployment and return its verification section. Every route
 * runs under tenant RLS: another tenant's deployment is 404.
 */
@Controller('v1/deployments/:deploymentId/checks/:checkId')
export class DeploymentRecoveryController {
  constructor(
    @Inject(DeploymentRecoveryService) private readonly recovery: DeploymentRecoveryService,
  ) {}

  /** Links a remediation task to the failed check. */
  @Post('remediation-tasks')
  @HttpCode(201)
  @RequireAction('signal.write')
  remediate(
    @Req() req: AppRequest,
    @Param('deploymentId') id: string,
    @Param('checkId') checkId: string,
    @Body() raw: unknown,
  ) {
    return this.recovery.remediate(
      ctxOf(req),
      uuidParam('deploymentId', id),
      uuidParam('checkId', checkId),
      parse(DeploymentCheckRemediationCreate, raw),
    );
  }

  /** Requests a rollback to an earlier release; promoting it keeps its own approval. */
  @Post('rollbacks')
  @HttpCode(201)
  @RequireAction('signal.write')
  rollback(
    @Req() req: AppRequest,
    @Param('deploymentId') id: string,
    @Param('checkId') checkId: string,
    @Body() raw: unknown,
  ) {
    return this.recovery.rollback(
      ctxOf(req),
      uuidParam('deploymentId', id),
      uuidParam('checkId', checkId),
      parse(DeploymentCheckRollbackCreate, raw),
    );
  }
}
