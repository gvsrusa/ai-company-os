import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { RunAbandonRequest } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { RunOutcomeReconciler } from './run-outcome.reconciler.js';
import { RunAbandonService } from './run-abandon.service.js';

/**
 * What the outcome reconciler last saw of a dispatched run (ADR-0093), and an owner's closure of
 * a fenced run whose outcome is unknown (ADR-0097).
 */
@Controller('v1')
export class RunOutcomeController {
  constructor(
    @Inject(RunOutcomeReconciler) private readonly outcomes: RunOutcomeReconciler,
    @Inject(RunAbandonService) private readonly abandonments: RunAbandonService,
  ) {}

  private scope(req: AppRequest) {
    return { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
  }

  @Get('agent-runs/:runId/outcome-check')
  @RequireAction('run.read')
  check(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.outcomes.check(this.scope(req), uuidParam('runId', id));
  }

  @Get('agent-runs/:runId/abandonment')
  @RequireAction('run.read')
  abandonment(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.abandonments.review(this.scope(req), uuidParam('runId', id));
  }

  @Post('agent-runs/:runId/abandon')
  @HttpCode(200)
  @RequireAction('run.abandon')
  abandon(@Req() req: AppRequest, @Param('runId') id: string, @Body() raw: unknown) {
    return this.abandonments.abandon(
      { scope: this.scope(req), correlationId: req.correlationId },
      uuidParam('runId', id),
      parse(RunAbandonRequest, raw),
    );
  }
}
