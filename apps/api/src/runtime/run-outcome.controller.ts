import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { RunOutcomeReconciler } from './run-outcome.reconciler.js';

/** What the outcome reconciler last saw of a dispatched run (ADR-0093). */
@Controller('v1')
export class RunOutcomeController {
  constructor(@Inject(RunOutcomeReconciler) private readonly outcomes: RunOutcomeReconciler) {}

  @Get('agent-runs/:runId/outcome-check')
  @RequireAction('run.read')
  check(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.outcomes.check(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('runId', id),
    );
  }
}
