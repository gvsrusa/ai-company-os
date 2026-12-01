import { Body, Controller, Get, Inject, Param, Put, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { TaskCoordinatorUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { TaskCoordinatorService } from './task-coordinator.service.js';

/** If-Match on the coordination revision: `"0"` while the task is unclaimed. */
function ifMatch(header: string | undefined): number {
  if (!header || header.trim() === '')
    throw new DomainError(
      'precondition_required',
      'If-Match with the current coordination revision is required.',
    );
  const m = /^"(0|[1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

/** ADR-0192: a task's coordinator; taking or handing off a task starts and grants nothing. */
@Controller('v1')
export class TaskCoordinatorController {
  constructor(@Inject(TaskCoordinatorService) private readonly svc: TaskCoordinatorService) {}

  private scope(req: AppRequest) {
    return { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
  }

  @Get('tasks/:taskId/coordinator')
  @RequireAction('project.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
  ) {
    const view = await this.svc.get(
      this.scope(req),
      requireTenant(req).role,
      uuidParam('taskId', id),
    );
    res.setHeader('ETag', etagFor(view.revision));
    res.setHeader('Cache-Control', 'no-store');
    return view;
  }

  @Put('tasks/:taskId/coordinator')
  @RequireAction('task.write')
  async put(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    const expected = ifMatch(req.header('if-match'));
    const input = parse(TaskCoordinatorUpdate, raw);
    const view = await this.svc.put(
      { scope: this.scope(req), correlationId: req.correlationId },
      requireTenant(req).role,
      taskId,
      expected,
      input.coordinatorId,
    );
    res.setHeader('ETag', etagFor(view.revision));
    res.setHeader('Cache-Control', 'no-store');
    return view;
  }
}
