import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { RunEventsQuery, RunFileCompareQuery, RunFilesQuery } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { RunEvidenceService } from './run-evidence.service.js';

/** ADR-0149: a run's timeline in pages and its outcome evidence, for the run inspector. */
@Controller('v1')
export class RunEvidenceController {
  constructor(@Inject(RunEvidenceService) private readonly evidence: RunEvidenceService) {}

  private scope(req: AppRequest) {
    return { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
  }

  @Get('agent-runs/:runId/events')
  @RequireAction('run.read')
  events(@Req() req: AppRequest, @Param('runId') id: string, @Query() raw: unknown) {
    return this.evidence.events(
      this.scope(req),
      uuidParam('runId', id),
      parse(RunEventsQuery, raw ?? {}),
    );
  }

  @Get('agent-runs/:runId/evidence')
  @RequireAction('run.read')
  outcomeEvidence(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.evidence.evidence(this.scope(req), uuidParam('runId', id));
  }

  /** ADR-0152: the files the run wrote, one row per path, with every recorded version. */
  @Get('agent-runs/:runId/files')
  @RequireAction('run.read')
  filesWritten(@Req() req: AppRequest, @Param('runId') id: string, @Query() raw: unknown) {
    return this.evidence.files(
      this.scope(req),
      uuidParam('runId', id),
      parse(RunFilesQuery, raw ?? {}),
    );
  }

  /** ADR-0157: one recorded write of a path compared with the path's previous write. */
  @Get('agent-runs/:runId/files/compare')
  @RequireAction('run.read')
  compareFile(@Req() req: AppRequest, @Param('runId') id: string, @Query() raw: unknown) {
    return this.evidence.compare(
      this.scope(req),
      uuidParam('runId', id),
      parse(RunFileCompareQuery, raw ?? {}),
    );
  }
}
