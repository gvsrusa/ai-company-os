import { Body, Controller, Get, Inject, Param, Put, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RepositoryMergeModeUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { MergeModeService } from './merge-mode.service.js';

/** If-Match for a merge mode: `"0"` while none is stored. */
function modeVersion(header: string | undefined): number {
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

/** Destination-safe merge mode per repository (ADR-0082). */
@Controller('v1')
export class MergeModeController {
  constructor(@Inject(MergeModeService) private readonly svc: MergeModeService) {}

  private ctx(req: AppRequest) {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Get('repositories/:repositoryId/merge-mode')
  @RequireAction('catalog.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
  ) {
    const m = await this.svc.get(this.ctx(req).scope, uuidParam('repositoryId', id));
    res.setHeader('ETag', etagFor(m.version));
    return m;
  }

  @Put('repositories/:repositoryId/merge-mode')
  @RequireAction('policy.manage')
  async put(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
    @Body() raw: unknown,
  ) {
    const repositoryId = uuidParam('repositoryId', id);
    const input = parse(RepositoryMergeModeUpdate, raw);
    const m = await this.svc.put(
      this.ctx(req),
      repositoryId,
      modeVersion(req.header('if-match')),
      input,
    );
    res.setHeader('ETag', etagFor(m.version));
    return m;
  }

  @Get('approval-requests/:requestId/merge-completion')
  @RequireAction('approval.read')
  forApproval(@Req() req: AppRequest, @Param('requestId') id: string) {
    return this.svc.forApproval(this.ctx(req).scope, uuidParam('requestId', id));
  }
}
