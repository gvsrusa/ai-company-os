import { Body, Controller, Get, Inject, Param, Put, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { RepositoryCheckPolicyUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { RequiredChecksService } from './required-checks.service.js';

/** If-Match for a required-check policy: `"0"` while none is stored. */
function policyVersion(header: string | undefined): number {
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

/** Required named CI checks before merge (ADR-0079). */
@Controller('v1')
export class RequiredChecksController {
  constructor(@Inject(RequiredChecksService) private readonly svc: RequiredChecksService) {}

  private ctx(req: AppRequest) {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Get('repositories/:repositoryId/required-checks')
  @RequireAction('catalog.read')
  async policy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
  ) {
    const p = await this.svc.policy(this.ctx(req).scope, uuidParam('repositoryId', id));
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Put('repositories/:repositoryId/required-checks')
  @RequireAction('policy.manage')
  async putPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
    @Body() raw: unknown,
  ) {
    const repositoryId = uuidParam('repositoryId', id);
    const input = parse(RepositoryCheckPolicyUpdate, raw);
    const p = await this.svc.putPolicy(
      this.ctx(req),
      repositoryId,
      policyVersion(req.header('if-match')),
      input,
    );
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Get('approval-requests/:requestId/required-checks')
  @RequireAction('approval.read')
  forApproval(@Req() req: AppRequest, @Param('requestId') id: string) {
    return this.svc.forApproval(this.ctx(req).scope, uuidParam('requestId', id));
  }
}
