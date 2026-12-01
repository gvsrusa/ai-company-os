import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import {
  BaselineCheckRecover,
  BaselineCheckRequest,
  RepositoryTestProfileUpdate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { TestProfileService } from './test-profile.service.js';
import { BaselineCheckService } from './test-profile-baseline.service.js';

const BaselineCheckQuery = z.object({ agentId: z.uuid() }).strict();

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
  constructor(
    @Inject(TestProfileService) private readonly svc: TestProfileService,
    @Inject(BaselineCheckService) private readonly baseline: BaselineCheckService,
  ) {}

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

  /** ADR-0118: what a baseline check of this task and employee runs, and its latest result. */
  @Get('tasks/:taskId/baseline-check')
  @RequireAction('run.read')
  baselineSelection(@Req() req: AppRequest, @Param('taskId') id: string, @Query() raw: unknown) {
    const q = parse(BaselineCheckQuery, raw);
    const c = this.ctx(req);
    return this.baseline.selectionView(c.scope, c.role, uuidParam('taskId', id), q.agentId);
  }

  /** ADR-0118: runs the repository's test profile on the unmodified head (If-Match: profile). */
  @Post('tasks/:taskId/baseline-checks')
  @HttpCode(202)
  @RequireAction('run.start')
  requestBaseline(@Req() req: AppRequest, @Param('taskId') id: string, @Body() raw: unknown) {
    const taskId = uuidParam('taskId', id);
    const input = parse(BaselineCheckRequest, raw);
    return this.baseline.request(
      this.ctx(req),
      taskId,
      input.agentId,
      profileVersion(req.header('if-match')),
    );
  }

  /**
   * ADR-0123: fails the selection's lost check (open past its deadline) and queues a replacement
   * (If-Match: profile). Auditors cannot; another tenant's or environment's check is 404.
   */
  @Post('tasks/:taskId/baseline-checks/:checkId/recover')
  @HttpCode(202)
  @RequireAction('run.start')
  recoverBaseline(
    @Req() req: AppRequest,
    @Param('taskId') id: string,
    @Param('checkId') checkId: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    const check = uuidParam('checkId', checkId);
    const input = parse(BaselineCheckRecover, raw);
    return this.baseline.recover(
      this.ctx(req),
      taskId,
      input.agentId,
      check,
      profileVersion(req.header('if-match')),
    );
  }

  @Get('baseline-checks/:checkId')
  @RequireAction('run.read')
  baselineCheck(@Req() req: AppRequest, @Param('checkId') id: string) {
    return this.baseline.get(this.ctx(req).scope, uuidParam('checkId', id));
  }
}
