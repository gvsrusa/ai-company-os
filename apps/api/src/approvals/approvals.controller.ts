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
import type { Kysely } from 'kysely';
import {
  ApprovalActionName,
  ApprovalDecisionCreate,
  ApprovalPolicyUpdate,
  ApprovalRequestCreate,
  ApprovalRequestQuery,
  ApprovalRevoke,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { ApprovalsService, type Ctx } from './approvals.service.js';

/** If-Match for a policy: `"0"` while the company still uses the default. */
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

/** Approval policies and gated high-risk actions (ORG-005, OPS-003, NFR-002; ADR-0033). */
@Controller('v1')
export class ApprovalsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Get('companies/:companyId/approval-policies')
  @RequireAction('approval.read')
  policies(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.approvals.listPolicies(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Put('companies/:companyId/approval-policies/:action')
  @RequireAction('policy.manage')
  async putPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Param('action') action: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const name = parse(ApprovalActionName, action);
    const input = parse(ApprovalPolicyUpdate, raw);
    const p = await this.approvals.putPolicy(
      this.ctx(req),
      companyId,
      name,
      policyVersion(req.header('if-match')),
      input,
    );
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Post('companies/:companyId/approval-requests')
  @HttpCode(201)
  @RequireAction('approval.request')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = this.ctx(req);
    const input = parse(ApprovalRequestCreate, raw);
    const r = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: input,
      },
      async (trx) => ({
        status: 201,
        body: await this.approvals.create(trx, ctx, companyId, input),
      }),
    );
    return send(res, r);
  }

  @Get('companies/:companyId/approval-requests')
  @RequireAction('approval.read')
  list(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    return this.approvals.list(
      this.ctx(req),
      uuidParam('companyId', id),
      parse(ApprovalRequestQuery, raw),
    );
  }

  @Get('approval-requests/:requestId')
  @RequireAction('approval.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
  ) {
    const r = await this.approvals.get(this.ctx(req), uuidParam('requestId', id));
    res.setHeader('ETag', etagFor(r.version));
    return r;
  }

  @Post('approval-requests/:requestId/decisions')
  @HttpCode(200)
  @RequireAction('approval.decide')
  async decide(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    const requestId = uuidParam('requestId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(ApprovalDecisionCreate, raw);
    const r = await this.approvals.decide(
      this.ctx(req),
      requestId,
      expected,
      input.decision,
      input.reason,
    );
    res.setHeader('ETag', etagFor(r.version));
    return r;
  }

  @Post('approval-requests/:requestId/execute')
  @HttpCode(200)
  @RequireAction('approval.decide')
  async execute(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
  ) {
    const requestId = uuidParam('requestId', id);
    const r = await this.approvals.execute(
      this.ctx(req),
      requestId,
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(r.version));
    return r;
  }

  /** Withdraws an open request before it executes (ADR-0075); owners and admins. */
  @Post('approval-requests/:requestId/revoke')
  @HttpCode(200)
  @RequireAction('approval.revoke')
  async revoke(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    const requestId = uuidParam('requestId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(ApprovalRevoke, raw);
    const r = await this.approvals.revoke(this.ctx(req), requestId, expected, input.reason);
    res.setHeader('ETag', etagFor(r.version));
    return r;
  }
}
