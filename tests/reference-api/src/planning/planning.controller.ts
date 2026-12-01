import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import {
  PlanDraftCancel,
  PlanDraftCreate,
  PlanDraftLaunch,
  PlanDraftObjectiveConfirm,
  PlanDraftPreviewQuery,
  PlanDraftQueueDismiss,
  PlanDraftRetry,
  PlanDraftSuccessorRemap,
  PlanDraftUpdate,
  PlanLaunchPreviewQuery,
  PlanReviewAnswer,
  PlanReviewHandoff,
  type AgentRun,
} from '@aicos/contracts';
import type { z } from 'zod';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { priorIdempotent, runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import { PlanningService, type Ctx } from './planning.service.js';
import { PlanLaunchService } from './plan-launch.service.js';

/**
 * Task plan drafts from an objective (ADR-0059). Drafting and applying follow the task-create
 * rules (`task.write`: owners, admins, members); reading follows `company.read`.
 */
@Controller('v1')
export class PlanningController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(PlanningService) private readonly planning: PlanningService,
    @Inject(PlanLaunchService) private readonly launcher: PlanLaunchService,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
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
    // A replayed create dispatches again: the record decides whether anything is left to do.
    await this.planning.dispatch({ ...ctx, actorType: 'human' }, draftId, 'now');
    // Answer with the state after hand-off: generating, failed with the reason, or — when the
    // hand-off is unconfirmed — generating with `dispatch.state` pending ("confirming dispatch").
    const now = await this.planning.getDraft(ctx.scope, draftId);
    return send(res, { status: result.status, body: now });
  }

  /**
   * ADR-0148: whether the selected planner can draft a plan for the selected project now, with
   * a specific remedy when it cannot. Read-only; the create applies the same checks again.
   * Planning permission (`task.write`), like the create it previews.
   */
  @Get('objectives/:objectiveId/plan-draft-preview')
  @RequireAction('task.write')
  preview(
    @Req() req: AppRequest,
    @Param('objectiveId') id: string,
    @Query() raw: Record<string, unknown>,
  ) {
    return this.planning.preview(
      this.ctx(req).scope,
      uuidParam('objectiveId', id),
      parse(PlanDraftPreviewQuery, raw),
    );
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

  /**
   * ADR-0114: "Use agreed successor" (If-Match): the chosen tasks map to the agreed requirement
   * that replaced a superseded one of the plan's snapshot. Planning permission (`task.write`).
   */
  @Post('plan-drafts/:draftId/successor-remaps')
  @HttpCode(200)
  @RequireAction('task.write')
  async remap(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanDraftSuccessorRemap, raw);
    return send(res, {
      status: 200,
      body: await this.planning.remapToSuccessor(this.ctx(req), draftId, expected, input),
    });
  }

  /**
   * ADR-0148: "Review objective changes" (If-Match): confirm that the ready plan, with its human
   * edits, serves the objective revision compared. Planning permission (`task.write`).
   */
  @Post('plan-drafts/:draftId/objective-confirmations')
  @HttpCode(200)
  @RequireAction('task.write')
  async confirmObjective(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanDraftObjectiveConfirm, raw);
    return send(res, {
      status: 200,
      body: await this.planning.confirmObjective(this.ctx(req), draftId, expected, input),
    });
  }

  /**
   * ADR-0091: withdraw a plan still being drafted or generated (If-Match). The creator, or an
   * owner/admin; another member is refused 403.
   */
  @Post('plan-drafts/:draftId/cancel')
  @HttpCode(200)
  @RequireAction('task.write')
  async cancel(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    parse(PlanDraftCancel, raw ?? {});
    const d = await this.planning.cancelDraft(
      this.ctx(req),
      draftId,
      expected,
      requireTenant(req).role,
    );
    return send(res, { status: 200, body: d });
  }

  /**
   * ADR-0095: remove a ready plan from the caller's own work queue for one draft version
   * (If-Match). Changes nothing but that person's queue.
   */
  @Post('plan-drafts/:draftId/queue-dismissal')
  @HttpCode(200)
  @RequireAction('task.write')
  async dismiss(@Req() req: AppRequest, @Param('draftId') id: string, @Body() raw: unknown) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanDraftQueueDismiss, raw ?? {});
    return this.planning.dismissFromQueue(
      this.ctx(req),
      draftId,
      expected,
      requireTenant(req).role,
      input.assignmentRevision,
    );
  }

  /** ADR-0139: who a plan's queue item waits for, and whether the caller may hand it off. */
  @Get('plan-drafts/:draftId/review')
  @RequireAction('company.read')
  review(@Req() req: AppRequest, @Param('draftId') id: string) {
    return this.planning.review(
      this.ctx(req).scope,
      uuidParam('draftId', id),
      requireTenant(req).role,
    );
  }

  /**
   * ADR-0139: "Hand off plan review" (If-Match: the draft version). Its current recipient, or an
   * owner/admin, names an active teammate who may apply plans; the queue item and its push move
   * to them. Authorship and apply permission do not change.
   */
  @Post('plan-drafts/:draftId/review-handoffs')
  @HttpCode(200)
  @RequireAction('task.write')
  async handOff(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanReviewHandoff, raw);
    const r = await this.planning.handOffReview(
      this.ctx(req),
      draftId,
      expected,
      requireTenant(req).role,
      input,
    );
    res.setHeader('ETag', etagFor(r.draftVersion));
    return r;
  }

  /**
   * ADR-0153: "Answer and return" (If-Match: the draft version reviewed). The teammate holding a
   * handoff with a question answers it; the plan returns to the reviewer it came from (or a chosen
   * eligible teammate when that reviewer can no longer apply plans) in the same transaction.
   */
  @Post('plan-drafts/:draftId/review-answers')
  @HttpCode(200)
  @RequireAction('task.write')
  async answer(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanReviewAnswer, raw);
    const r = await this.planning.answerReview(
      this.ctx(req),
      draftId,
      expected,
      requireTenant(req).role,
      input,
    );
    res.setHeader('ETag', etagFor(r.draftVersion));
    return r;
  }

  /**
   * ADR-0103: "Generate again" for a failed draft (If-Match, Idempotency-Key): 201 with the new
   * draft after its hand-off, or 200 with the draft that already replaced it. The creator, or an
   * owner/admin; another member is refused 403.
   */
  @Post('plan-drafts/:draftId/retry')
  @RequireAction('task.write')
  async retry(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(PlanDraftRetry, raw ?? {});
    const ctx = this.ctx(req);
    const role = requireTenant(req).role;
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: { expected, ...input },
      },
      async (trx) => {
        const r = await this.planning.retryDraft(trx, ctx, draftId, expected, role);
        return { status: r.replaced ? 200 : 201, body: r.draft };
      },
    );
    const next = result.body.id as string;
    // As after a create: the dispatch record decides whether anything is left to hand off.
    await this.planning.dispatch({ ...ctx, actorType: 'human' }, next, 'now');
    const now = await this.planning.getDraft(ctx.scope, next);
    return send(res, { status: result.status, body: now });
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

  /** ADR-0062: the created tasks of an applied draft, what each waits for, how it was launched. */
  @Get('plan-drafts/:draftId/launch')
  @RequireAction('company.read')
  launchView(@Req() req: AppRequest, @Param('draftId') id: string) {
    return this.launcher.view(this.ctx(req).scope, uuidParam('draftId', id));
  }

  /**
   * ADR-0139: one launch row previewed for the employee and repository selected for it, without
   * attaching the repository. Read-only (`company.read`); the launch re-checks everything.
   */
  @Get('plan-drafts/:draftId/launch-preview')
  @RequireAction('company.read')
  launchPreview(
    @Req() req: AppRequest,
    @Param('draftId') id: string,
    @Query() raw: Record<string, unknown>,
  ) {
    return this.launcher.preview(
      this.ctx(req).scope,
      requireTenant(req).role,
      uuidParam('draftId', id),
      parse(PlanLaunchPreviewQuery, raw),
    );
  }

  /**
   * ADR-0062: authorize execution of an applied plan in one pass — start the tasks that wait for
   * nothing, authorize one run in advance for the others. Starting runs needs `run.start`.
   * Idempotent: a replay (same Idempotency-Key, or a task already launched from this draft)
   * creates nothing new. Runs are dispatched after commit, like a start from the task page.
   */
  @Post('plan-drafts/:draftId/launch')
  @HttpCode(200)
  @RequireAction('run.start')
  async launch(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('draftId') id: string,
    @Body() raw: unknown,
  ) {
    const draftId = uuidParam('draftId', id);
    const ctx = this.ctx(req);
    const input = parse(PlanDraftLaunch, raw);
    const idem = {
      userId: ctx.scope.userId,
      key: req.header('idempotency-key'),
      method: 'POST',
      path: req.path,
      tenantId: ctx.scope.tenantId,
      body: input,
    };
    const prior = await priorIdempotent(this.db, idem);
    if (prior) return send(res, prior);
    const ready = await this.launcher.readiness(ctx.scope, draftId, input.items);
    // ADR-0133: provider heads for pinned items, read before any task lock is taken.
    const heads = await this.launcher.observeHeads(ctx.scope, input.items);
    // Dispatch only runs of a launch that executed AND committed here (not a stored replay).
    let started: z.infer<typeof AgentRun>[] = [];
    let ran = false;
    let committed: z.infer<typeof AgentRun>[] = [];
    const result = await runIdempotent(
      this.db,
      async (fn) => {
        ran = false;
        const r = await withTenantTx(this.db, ctx.scope, fn);
        if (ran) committed = started;
        return r;
      },
      idem,
      async (trx) => {
        started = [];
        const body = await this.launcher.launch(trx, ctx, draftId, input, ready, started, heads);
        ran = true;
        return { status: 200, body };
      },
    );
    // Every committed run is handed off; one refusal does not leave the others to the
    // dispatch reconciler (ADR-0065). The first refusal is reported, as a single start does.
    let refusal: unknown = null;
    for (const run of committed)
      await this.runtime.dispatch(ctx.scope, run).catch((e: unknown) => {
        refusal ??= e;
      });
    if (refusal) throw refusal;
    return send(res, result);
  }
}
