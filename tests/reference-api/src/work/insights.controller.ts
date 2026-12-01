import {
  Body,
  Controller,
  Delete,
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
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import {
  CodingSetupQuery,
  FirstDeliverableQuery,
  ListQuery,
  RequirementCarryForwardCreate,
  RequirementCreate,
  RequirementLinkCandidateQuery,
  RequirementLinkCreate,
  RequirementSupersede,
  RequirementUpdate,
  RunnableBlockersQuery,
  RunnableWorkQuery,
  TaskFollowUpCreate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import type { CursorCodec } from '../common/cursor.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { InsightsService } from './insights.service.js';
import { BlockerImpactService } from './blocker-impact.service.js';
import { CodingSetupService } from './coding-setup.service.js';
import { FirstDeliverableService } from './first-deliverable.service.js';
import { ReviewerAssignmentService } from './reviewer-assignment.service.js';
import { RequirementsService, type Ctx } from './requirements.service.js';

/** Project dashboard, timeline and requirements traceability (WORK-001, WORK-004). */
@Controller('v1')
export class InsightsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(InsightsService) private readonly insights: InsightsService,
    @Inject(RequirementsService) private readonly requirements: RequirementsService,
    @Inject(BlockerImpactService) private readonly impact: BlockerImpactService,
    @Inject(CodingSetupService) private readonly codingSetup: CodingSetupService,
    @Inject(ReviewerAssignmentService) private readonly reviewers: ReviewerAssignmentService,
    @Inject(FirstDeliverableService) private readonly firstDeliverable: FirstDeliverableService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  /** Shared create flow: strict validation, idempotency, one transaction, audit inside. */
  private async create<S extends z.ZodType>(
    req: AppRequest,
    res: Response,
    raw: unknown,
    schema: S,
    run: (trx: Transaction<Schema>, ctx: Ctx, input: z.infer<S>) => Promise<object>,
  ) {
    const ctx = this.ctx(req);
    const input = parse(schema, raw);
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
        body: (await run(trx, ctx, input)) as Record<string, unknown>,
      }),
    );
    return send(res, result);
  }

  @Get('projects/:projectId/dashboard')
  @RequireAction('project.read')
  dashboard(@Req() req: AppRequest, @Param('projectId') id: string) {
    return this.insights.dashboard(this.ctx(req).scope, uuidParam('projectId', id));
  }

  /** Open blockers across the company, ranked by the work they hold up (WORK-001). */
  @Get('companies/:companyId/blocker-impact')
  @RequireAction('project.read')
  blockerImpact(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.impact.company(this.ctx(req).scope, uuidParam('companyId', id));
  }

  /** ADR-0165: the runnable task that would clear the most blockers; starts nothing. */
  @Get('companies/:companyId/runnable-blockers')
  @RequireAction('project.read')
  runnableBlockersFor(
    @Req() req: AppRequest,
    @Param('companyId') id: string,
    @Query() raw: unknown,
  ) {
    const q = parse(RunnableBlockersQuery, raw);
    return this.codingSetup.runnableBlockers(
      this.ctx(req).scope,
      requireTenant(req).role,
      uuidParam('companyId', id),
      q.cursor,
    );
  }

  /** The prerequisites of the project's first coding run, each as observed now (RUN-013). */
  @Get('projects/:projectId/coding-setup')
  @RequireAction('project.read')
  codingSetupFor(@Req() req: AppRequest, @Param('projectId') id: string, @Query() raw: unknown) {
    const q = parse(CodingSetupQuery, raw);
    return this.codingSetup.project(
      this.ctx(req).scope,
      requireTenant(req).role,
      uuidParam('projectId', id),
      q.task,
      q.cursor,
      q.scan === 'all',
    );
  }

  /** ADR-0152: the project's next runnable coding task and employee; starts nothing. */
  @Get('projects/:projectId/runnable-work')
  @RequireAction('project.read')
  runnableWorkFor(@Req() req: AppRequest, @Param('projectId') id: string, @Query() raw: unknown) {
    const q = parse(RunnableWorkQuery, raw);
    return this.codingSetup.runnable(
      this.ctx(req).scope,
      requireTenant(req).role,
      uuidParam('projectId', id),
      q.cursor,
    );
  }

  /** ADR-0138: where to continue the first deliverable from organization Home; starts nothing. */
  @Get('tenants/:tenantId/first-deliverable')
  @RequireAction('project.read')
  firstDeliverableFor(
    @Req() req: AppRequest,
    @Param('tenantId') _id: string,
    @Query() raw: unknown,
  ) {
    const q = parse(FirstDeliverableQuery, raw);
    return this.firstDeliverable.resume(
      this.ctx(req).scope,
      requireTenant(req).role,
      q.project,
      q.company,
    );
  }

  /** Who a review may be assigned to: the role set assignment writes enforce (ADR-0094). */
  @Get('tenants/:tenantId/reviewer-candidates')
  @RequireAction('tenant.read')
  reviewerCandidates(@Req() req: AppRequest, @Param('tenantId') _id: string) {
    return this.reviewers.candidates(this.ctx(req).scope);
  }

  /** Whether the task's named reviewer can still decide its review (ADR-0094). */
  @Get('tasks/:taskId/reviewer-assignment')
  @RequireAction('project.read')
  reviewerAssignment(@Req() req: AppRequest, @Param('taskId') id: string) {
    return this.reviewers.assignment(
      this.ctx(req).scope,
      requireTenant(req).role,
      uuidParam('taskId', id),
    );
  }

  @Get('projects/:projectId/timeline')
  @RequireAction('project.read')
  timeline(@Req() req: AppRequest, @Param('projectId') id: string, @Query() raw: unknown) {
    const q = parse(ListQuery, raw);
    return this.insights.timeline(
      this.ctx(req).scope,
      uuidParam('projectId', id),
      this.cursors,
      q.limit,
      q.cursor,
    );
  }

  @Post('projects/:projectId/requirements')
  @HttpCode(201)
  @RequireAction('requirement.write')
  createRequirement(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    return this.create(req, res, raw, RequirementCreate, (trx, ctx, input) =>
      this.requirements.create(trx, ctx, projectId, input),
    );
  }

  @Get('projects/:projectId/requirements')
  @RequireAction('project.read')
  listRequirements(@Req() req: AppRequest, @Param('projectId') id: string) {
    return this.requirements.list(this.ctx(req).scope, uuidParam('projectId', id));
  }

  @Patch('requirements/:requirementId')
  @RequireAction('requirement.write')
  async updateRequirement(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
    @Body() raw: unknown,
  ) {
    const requirementId = uuidParam('requirementId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(RequirementUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.requirements.update(this.ctx(req), requirementId, expected, input),
    });
  }

  /**
   * ADR-0111: replace (with a new successor) or drop a requirement, with a reason. Version-checked
   * with If-Match and idempotent; the result names the successor when one was created.
   */
  @Post('requirements/:requirementId/supersede')
  @HttpCode(200)
  @RequireAction('requirement.write')
  async supersedeRequirement(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
    @Body() raw: unknown,
  ) {
    const requirementId = uuidParam('requirementId', id);
    const expected = expectedVersion(req.header('if-match'));
    const ctx = this.ctx(req);
    const input = parse(RequirementSupersede, raw);
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: { ...input, expected },
      },
      async (trx) => ({
        status: 200,
        body: await this.requirements.supersede(trx, ctx, requirementId, expected, input),
      }),
    );
    return send(res, result);
  }

  @Post('requirements/:requirementId/links')
  @HttpCode(201)
  @RequireAction('requirement.write')
  addLink(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
    @Body() raw: unknown,
  ) {
    const requirementId = uuidParam('requirementId', id);
    return this.create(req, res, raw, RequirementLinkCreate, (trx, ctx, input) =>
      this.requirements.addLink(trx, ctx, requirementId, input),
    );
  }

  @Delete('requirements/:requirementId/links/:linkId')
  @HttpCode(204)
  @RequireAction('requirement.write')
  async removeLink(
    @Req() req: AppRequest,
    @Param('requirementId') id: string,
    @Param('linkId') link: string,
  ) {
    await this.requirements.removeLink(
      this.ctx(req),
      uuidParam('requirementId', id),
      uuidParam('linkId', link),
    );
  }

  /** What this requirement can be linked to; the same people and scope as adding a link. */
  @Get('requirements/:requirementId/link-candidates')
  @RequireAction('requirement.write')
  linkCandidates(
    @Req() req: AppRequest,
    @Param('requirementId') id: string,
    @Query() raw: unknown,
  ) {
    return this.requirements.linkCandidates(
      this.ctx(req).scope,
      uuidParam('requirementId', id),
      this.cursors,
      parse(RequirementLinkCandidateQuery, raw),
    );
  }

  @Get('requirements/:requirementId/trace')
  @RequireAction('project.read')
  async trace(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
  ) {
    const t = await this.requirements.trace(this.ctx(req).scope, uuidParam('requirementId', id));
    res.setHeader('ETag', etagFor(t.requirement.version));
    return t;
  }

  /** ADR-0121: tasks of the replaced requirement that may be carried forward to this successor. */
  @Get('requirements/:requirementId/carry-forward')
  @RequireAction('project.read')
  async carryForwardView(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
  ) {
    const v = await this.requirements.carryForwardView(
      this.ctx(req).scope,
      uuidParam('requirementId', id),
    );
    res.setHeader('ETag', etagFor(v.successor.version));
    return v;
  }

  /**
   * ADR-0121: link chosen unstarted tasks of the predecessor to this agreed successor as well.
   * `If-Match` is the successor's version; idempotent with `Idempotency-Key`.
   */
  @Post('requirements/:requirementId/carry-forward')
  @HttpCode(200)
  @RequireAction('requirement.write')
  async carryForward(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
    @Body() raw: unknown,
  ) {
    const requirementId = uuidParam('requirementId', id);
    const expected = expectedVersion(req.header('if-match'));
    const ctx = this.ctx(req);
    const input = parse(RequirementCarryForwardCreate, raw);
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: { ...input, expected },
      },
      async (trx) => ({
        status: 200,
        body: await this.requirements.carryForward(trx, ctx, requirementId, expected, input),
      }),
    );
    return send(res, result);
  }

  /**
   * ADR-0126: a fresh backlog task on this agreed successor for a task of the predecessor that
   * can no longer be carried forward. `If-Match` is the successor's version; idempotent with
   * `Idempotency-Key` (a replay returns the same task).
   */
  @Post('requirements/:requirementId/follow-ups')
  @RequireAction('requirement.write')
  async createFollowUp(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requirementId') id: string,
    @Body() raw: unknown,
  ) {
    const requirementId = uuidParam('requirementId', id);
    const expected = expectedVersion(req.header('if-match'));
    const ctx = this.ctx(req);
    const input = parse(TaskFollowUpCreate, raw);
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body: { ...input, expected },
      },
      async (trx) => ({
        status: 201,
        body: await this.requirements.createFollowUp(trx, ctx, requirementId, expected, input),
      }),
    );
    return send(res, result);
  }
}
