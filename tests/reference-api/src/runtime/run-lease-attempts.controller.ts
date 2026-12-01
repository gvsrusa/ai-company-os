import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { RunLeaseAttemptsService } from './run-lease-attempts.service.js';

/** ADR-0162: the run's private-worker lease timeline, for the run inspector. */
@Controller('v1')
export class RunLeaseAttemptsController {
  constructor(@Inject(RunLeaseAttemptsService) private readonly leases: RunLeaseAttemptsService) {}

  @Get('agent-runs/:runId/lease-attempts')
  @RequireAction('run.read')
  attempts(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.leases.attempts(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('runId', id),
    );
  }
}
