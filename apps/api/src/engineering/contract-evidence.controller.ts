import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ContractEvidenceExceptionCreate, RepositoryMergePolicyUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { ContractEvidenceService } from './contract-evidence.js';

/** If-Match for a merge policy: `"0"` while none is stored. */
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

/** Contract evidence before a protected pull request merge (ADR-0063). */
@Controller('v1')
export class ContractEvidenceController {
  constructor(@Inject(ContractEvidenceService) private readonly svc: ContractEvidenceService) {}

  private ctx(req: AppRequest) {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Get('repositories/:repositoryId/merge-policy')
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

  @Put('repositories/:repositoryId/merge-policy')
  @RequireAction('policy.manage')
  async putPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('repositoryId') id: string,
    @Body() raw: unknown,
  ) {
    const repositoryId = uuidParam('repositoryId', id);
    const input = parse(RepositoryMergePolicyUpdate, raw);
    const p = await this.svc.putPolicy(
      this.ctx(req),
      repositoryId,
      policyVersion(req.header('if-match')),
      input.requireContractEvidence,
    );
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Get('pull-requests/:pullRequestId/contract-evidence')
  @RequireAction('project.read')
  forPullRequest(@Req() req: AppRequest, @Param('pullRequestId') id: string) {
    return this.svc.forPullRequest(this.ctx(req), uuidParam('pullRequestId', id));
  }

  @Post('pull-requests/:pullRequestId/impact-checks/:checkId/exception')
  @HttpCode(201)
  @RequireAction('policy.manage')
  recordException(
    @Req() req: AppRequest,
    @Param('pullRequestId') id: string,
    @Param('checkId') checkId: string,
    @Body() raw: unknown,
  ) {
    return this.svc.recordException(
      this.ctx(req),
      uuidParam('pullRequestId', id),
      uuidParam('checkId', checkId),
      parse(ContractEvidenceExceptionCreate, raw).reason,
    );
  }

  @Get('approval-requests/:requestId/contract-evidence')
  @RequireAction('approval.read')
  forApproval(@Req() req: AppRequest, @Param('requestId') id: string) {
    return this.svc.forApproval(this.ctx(req), uuidParam('requestId', id));
  }
}
