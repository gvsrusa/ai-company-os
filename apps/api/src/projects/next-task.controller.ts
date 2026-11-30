import { Body, Controller, Get, Inject, Param, Put, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ProjectNextTaskQuery, ProjectNextTaskUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { NextTaskService } from './next-task.service.js';

/** If-Match for a choice that may not exist yet: `"0"` while the project never had one. */
function ifMatch(header: string | undefined): number {
  if (!header || header.trim() === '')
    throw new DomainError(
      'precondition_required',
      'If-Match with the current version ETag is required.',
    );
  const m = /^"(0|[1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

/** ADR-0182: a project's Next task; choosing or clearing it dispatches nothing. */
@Controller('v1')
export class NextTaskController {
  constructor(@Inject(NextTaskService) private readonly nextTask: NextTaskService) {}

  private scope(req: AppRequest) {
    return { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
  }

  @Get('projects/:projectId/next-task')
  @RequireAction('project.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Query() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const q = parse(ProjectNextTaskQuery, raw);
    const view = await this.nextTask.get(
      this.scope(req),
      requireTenant(req).role,
      projectId,
      q.cursor,
      q.find === 'employee',
    );
    return send(res, { status: 200, body: view });
  }

  @Put('projects/:projectId/next-task')
  @RequireAction('task.write')
  async put(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const expected = ifMatch(req.header('if-match'));
    const input = parse(ProjectNextTaskUpdate, raw);
    const view = await this.nextTask.put(
      { scope: this.scope(req), correlationId: req.correlationId },
      requireTenant(req).role,
      projectId,
      expected,
      input,
    );
    return send(res, { status: 200, body: view });
  }
}
