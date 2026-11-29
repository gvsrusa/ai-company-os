import { Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { PublicationChecksService } from './publication-checks.service.js';

/** ADR-0167: read-only checks of what a terminal run's publication left on GitHub. */
@Controller('v1')
export class PublicationChecksController {
  constructor(
    @Inject(PublicationChecksService) private readonly checks: PublicationChecksService,
  ) {}

  @Get('agent-runs/:runId/publication-checks')
  @RequireAction('run.read')
  list(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.checks.list(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('runId', id),
    );
  }

  /** Reads the provider and stores one dated observation; never changes the run. */
  @Post('agent-runs/:runId/publication-checks')
  @HttpCode(201)
  @RequireAction('run.start')
  check(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.checks.check(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('runId', id),
    );
  }
}
