import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { PlanDraftCreate, PlanDraftUpdate } from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { PlanningService, type Ctx } from './planning.service.js';

/**
 * Task plan drafts from an objective (ADR-0059). Drafting and applying follow the task-create
 * rules (`task.write`: owners, admins, members); reading follows `company.read`.
 */
@Controller('v1')
export class PlanningController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(PlanningService) private readonly planning: PlanningService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  @Post('objectives/:objectiveId/plan-drafts')
  @HttpCode(201)
  @RequireAction('task.write')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('objectiveId') id: string,
    @Body() raw: unknown,
  ) {
    const objectiveId = uuidParam('objectiveId', id);
    const ctx = this.ctx(req);
    const input = parse(PlanDraftCreate, raw);
    const result = await runIdempotent(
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
        body: await this.planning.createDraft(trx, ctx, objectiveId, input),
      }),
    );
    const draftId = result.body.id as string;
    await this.planning.dispatch(ctx.scope, draftId);
    // Answer with the state after hand-off (generating, or failed with the reason).
    const now = await this.planning.getDraft(ctx.scope, draftId);
    return send(res, { status: result.status, body: now });
  }

  @Get('objectives/:objectiveId/plan-drafts')
  @RequireAction('company.read')
  list(@Req() req: AppRequest, @Param('objectiveId') id: string) {
    return this.planning.listDrafts(this.ctx(req).scope, uuidParam('objectiveId', id));
  }

  @Get('plan-drafts/:draftId')
  @RequireAction('company.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
  ) {
    const d = await this.planning.getDraft(this.ctx(req).scope, uuidParam('draftId', id));
    res.setHeader('ETag', etagFor(d.version));
    return d;
  }

  @Patch('plan-drafts/:draftId')
  @RequireAction('task.write')
  async update(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanDraftUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.planning.updateDraft(this.ctx(req), draftId, expected, input),
    });
  }

  @Post('plan-drafts/:draftId/apply')
  @HttpCode(200)
  @RequireAction('task.write')
  async apply(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const ctx = this.ctx(req);
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: { expected },
      },
      async (trx) => ({
        status: 200,
        body: await this.planning.applyDraft(trx, ctx, draftId, expected),
      }),
    );
    return send(res, result);
  }
}
