import { Body, Controller, Get, Inject, Param, Put, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RepositoryTestProfileUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { TestProfileService } from './test-profile.service.js';

/** If-Match for a test profile: `"0"` while none is stored. */
function profileVersion(header: string | undefined): number {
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

/** Repository test profiles and rework continuation (ADR-0074). */
@Controller('v1')
export class TestProfileController {
  constructor(@Inject(TestProfileService) private readonly svc: TestProfileService) {}

  private ctx(req: AppRequest) {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Get('repositories/:repositoryId/test-profile')
  @RequireAction('catalog.read')
  async profile(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
  ) {
    const p = await this.svc.profile(this.ctx(req).scope, uuidParam('repositoryId', id));
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Put('repositories/:repositoryId/test-profile')
  @RequireAction('policy.manage')
  async putProfile(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
    @Body() raw: unknown,
  ) {
    const repositoryId = uuidParam('repositoryId', id);
    const input = parse(RepositoryTestProfileUpdate, raw);
    const p = await this.svc.putProfile(
      this.ctx(req),
      repositoryId,
      profileVersion(req.header('if-match')),
      input,
    );
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Get('agent-runs/:runId/continuation')
  @RequireAction('run.read')
  continuation(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.svc.continuation(this.ctx(req).scope, uuidParam('runId', id));
  }
}
