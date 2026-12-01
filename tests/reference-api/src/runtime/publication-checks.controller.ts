import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { PublicationEvidenceAttach } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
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

  /**
   * ADR-0170: attaches a verified pull request to the run's task as dated evidence after
   * comparing GitHub again. 201 with the new record; 200 with the one already attached.
   */
  @Post('agent-runs/:runId/publication-checks/:checkId/task-evidence')
  @HttpCode(201)
  @RequireAction('task.write')
  async attach(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('runId') id: string,
    @Param('checkId') checkId: string,
    @Body() raw: unknown,
  ) {
    const r = await this.checks.attach(
      {
        scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
        correlationId: req.correlationId,
      },
      uuidParam('runId', id),
      uuidParam('checkId', checkId),
      parse(PublicationEvidenceAttach, raw),
    );
    if (!r.created) res.status(200);
    return r.attached;
  }
}
