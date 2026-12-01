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
import {
  DeliveryCostQuery,
  DriftFindingQuery,
  DriftFindingResolve,
  ListQuery,
  OutstandingHoldsQuery,
  ReconciliationScheduleUpdate,
  SpendLimitUpdate,
  SpendReconciliationRequest,
  SpendTargetUpdate,
  UsageQuery,
  WorkQueueQuery,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { CURSORS } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { OperationsService } from './operations.service.js';
import { ReconciliationService } from './reconciliation.service.js';
import { UsageService } from './usage.service.js';
import { SpendReconciliationService } from './spend-reconciliation.service.js';
import { SpendLedgerWorkers } from '../runtime/ledger-workers.js';
import { ledgerWorkerMessage } from '../runtime/spend-assessment.js';
import { WorkQueueService } from './work-queue.service.js';

/** If-Match for a record that may not exist yet: "0" means "create it". */
function versionOrZero(header: string | undefined): number {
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

const scope = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});

/** Approval center, audit trail, operations summary and reconciliation (M6). */
@Controller('v1')
export class OperationsController {
  constructor(
    @Inject(OperationsService) private readonly ops: OperationsService,
    @Inject(ReconciliationService) private readonly recon: ReconciliationService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(WorkQueueService) private readonly queue: WorkQueueService,
    @Inject(UsageService) private readonly usage: UsageService,
    @Inject(SpendReconciliationService) private readonly spendRecon: SpendReconciliationService,
    @Inject(SpendLedgerWorkers) private readonly ledgerWorkers: SpendLedgerWorkers,
  ) {}

  /** One queue of what the caller can act on, across companies (ADR-0051). */
  @Get('tenants/:tenantId/work-queue')
  @RequireAction('tenant.read')
  workQueue(@Req() req: AppRequest, @Query() raw: unknown) {
    return this.queue.list(
      scope(req),
      requireTenant(req).role,
      this.cursors,
      parse(WorkQueueQuery, raw),
    );
  }

  /** Month-to-date recorded spend per project next to its advisory target (ADR-0051). */
  @Get('tenants/:tenantId/usage')
  @RequireAction('run.read')
  monthlyUsage(@Req() req: AppRequest, @Query() raw: unknown) {
    return this.usage.month(scope(req), parse(UsageQuery, raw).month);
  }

  /** Model cost per task accepted in a UTC month, by project; `projectId` drills down (OPS-002). */
  @Get('tenants/:tenantId/delivery-cost')
  @RequireAction('run.read')
  deliveryCost(@Req() req: AppRequest, @Query() raw: unknown) {
    const q = parse(DeliveryCostQuery, raw);
    return this.usage.deliveryCost(scope(req), q.month, q.projectId);
  }

  /** Owners and admins set or clear a project's advisory monthly target (If-Match; "0" creates). */
  @Put('projects/:projectId/spend-target')
  @RequireAction('policy.manage')
  async putSpendTarget(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const expected = versionOrZero(req.header('if-match'));
    const input = parse(SpendTargetUpdate, raw);
    const t = await this.usage.putTarget(
      { scope: scope(req), correlationId: req.correlationId },
      projectId,
      expected,
      input,
    );
    res.setHeader('ETag', etagFor(t.version));
    return t;
  }

  /** A project's hard monthly limit, this month's ledger and the holds behind it (ADR-0069). */
  @Get('projects/:projectId/spend-limit')
  @RequireAction('run.read')
  async getSpendLimit(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
  ) {
    const l = await this.usage.getLimit(scope(req), uuidParam('projectId', id));
    res.setHeader('ETag', etagFor(l.version));
    return l;
  }

  /** Owners and admins set, change or clear a project's hard monthly limit (ADR-0069). */
  @Put('projects/:projectId/spend-limit')
  @RequireAction('policy.manage')
  async putSpendLimit(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const expected = versionOrZero(req.header('if-match'));
    const input = parse(SpendLimitUpdate, raw);
    const l = await this.usage.putLimit(
      { scope: scope(req), correlationId: req.correlationId },
      projectId,
      expected,
      input,
    );
    res.setHeader('ETag', etagFor(l.version));
    return l;
  }

  /**
   * Outstanding holds of every UTC month, oldest first (ADR-0090); members read them like the
   * limit, owners and admins reconcile them through the preview and settlement below.
   */
  @Get('projects/:projectId/spend-limit/holds')
  @RequireAction('run.read')
  outstandingHolds(@Req() req: AppRequest, @Param('projectId') id: string, @Query() raw: unknown) {
    return this.usage.outstandingHolds(
      scope(req),
      uuidParam('projectId', id),
      this.cursors,
      parse(OutstandingHoldsQuery, raw),
    );
  }

  /**
   * What settling an ambiguous hold would do, from the provider's usage record of the call's
   * answer (ADR-0083); or why no record matches (the hold then stays in full).
   */
  @Get('projects/:projectId/spend-limit/holds/:reservationId/reconciliation')
  @RequireAction('policy.manage')
  reconciliationPreview(
    @Req() req: AppRequest,
    @Param('projectId') id: string,
    @Param('reservationId') reservationId: string,
  ) {
    return this.spendRecon.preview(
      scope(req),
      uuidParam('projectId', id),
      uuidParam('reservationId', reservationId),
    );
  }

  /** Owners and admins settle an ambiguous hold once from the provider record (ADR-0083). */
  @Post('projects/:projectId/spend-limit/holds/:reservationId/reconciliation')
  @RequireAction('policy.manage')
  @HttpCode(200)
  reconcileHold(
    @Req() req: AppRequest,
    @Param('projectId') id: string,
    @Param('reservationId') reservationId: string,
    @Body() raw: unknown,
  ) {
    return this.spendRecon.reconcile(
      { scope: scope(req), correlationId: req.correlationId },
      uuidParam('projectId', id),
      uuidParam('reservationId', reservationId),
      parse(SpendReconciliationRequest, raw),
    );
  }

  /** Whether a spend-ledger worker polls, for forms that queue work (ADR-0081, ADR-0083). */
  @Get('tenants/:tenantId/ledger-workers')
  @RequireAction('run.read')
  async ledgerWorkerAvailability() {
    const state = await this.ledgerWorkers.state();
    return { state, message: ledgerWorkerMessage(state) };
  }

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
    return this.recon.run(
      { scope: scope(req), correlationId: req.correlationId },
      uuidParam('companyId', id),
      { trigger: 'manual' },
    );
  }

  @Get('companies/:companyId/reconciliation-schedule')
  @RequireAction('run.read')
  async getSchedule(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
  ) {
    const s = await this.recon.schedule(scope(req), uuidParam('companyId', id));
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }

  @Put('companies/:companyId/reconciliation-schedule')
  @RequireAction('integration.manage')
  async putSchedule(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const expected = versionOrZero(req.header('if-match'));
    const input = parse(ReconciliationScheduleUpdate, raw);
    const s = await this.recon.putSchedule(
      { scope: scope(req), correlationId: req.correlationId },
      companyId,
      expected,
      input,
    );
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }

  @Get('companies/:companyId/reconciliation-runs')
  @RequireAction('run.read')
  runs(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.recon.runs(scope(req), uuidParam('companyId', id));
  }

  @Get('companies/:companyId/drift-findings')
  @RequireAction('catalog.read')
  findings(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    return this.recon.findings(
      scope(req),
      uuidParam('companyId', id),
      parse(DriftFindingQuery, raw),
    );
  }

  @Post('drift-findings/:findingId/resolve')
  @RequireAction('catalog.write')
  async resolve(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('findingId') id: string,
    @Body() raw: unknown,
  ) {
    const findingId = uuidParam('findingId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(DriftFindingResolve, raw);
    const f = await this.recon.resolve(
      { scope: scope(req), correlationId: req.correlationId },
      findingId,
      expected,
      input.reason,
    );
    return send(res, { status: 200, body: f });
  }
}
