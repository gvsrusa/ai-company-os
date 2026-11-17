import { Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { ListQuery } from '@aicos/contracts';
import { CURSORS } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { OperationsService } from './operations.service.js';

const scope = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});

/** Approval center, audit trail, operations summary and reconciliation (M6). */
@Controller('v1')
export class OperationsController {
  constructor(
    @Inject(OperationsService) private readonly ops: OperationsService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Get('tenants/:tenantId/approvals')
  @RequireAction('tenant.read')
  async approvals(@Req() req: AppRequest) {
    return { items: await this.ops.approvals(scope(req), requireTenant(req).role) };
  }

  @Get('tenants/:tenantId/audit-events')
  @RequireAction('audit.read')
  audit(@Req() req: AppRequest, @Query() raw: unknown) {
    const q = parse(ListQuery, raw);
    return this.ops.audit(scope(req), this.cursors, q.limit, q.cursor);
  }

  @Get('tenants/:tenantId/operations')
  @RequireAction('run.read')
  summary(@Req() req: AppRequest) {
    return this.ops.summary(scope(req), requireTenant(req).role);
  }

  @Post('companies/:companyId/reconciliation')
  @HttpCode(200)
  @RequireAction('integration.manage')
  reconcile(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.ops.reconcile(
      { scope: scope(req), correlationId: req.correlationId },
      uuidParam('companyId', id),
    );
  }
}
