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
  Put,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import {
  AgentCreate,
  AgentUpdate,
  ExecutionPolicyUpdate,
  ModelEndpointCreate,
  ModelEndpointUpdate,
  RunIntentPut,
  RunIntentRenew,
  RunPreviewQuery,
  RunStart,
  TaskCreate,
  TaskListQuery,
  TaskTransitionRequest,
  TaskUpdate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { CursorCodec } from '../common/cursor.js';
import { RuntimeService, type Ctx } from './runtime.service.js';
import { BaselineCheckService } from '../engineering/test-profile-baseline.service.js';
import { DomainError } from '@aicos/domain';
import { listTaskView } from '../work/task-list.js';

/** If-Match parser that also accepts "0" (create-from-defaults for policies). */
function ifMatch(header: string | undefined): number {
  if (!header)
    throw new DomainError(
      'precondition_required',
      'If-Match with the current version ETag is required.',
    );
  const m = /^"(0|[1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

/** Agent runtime (M3, SAD §8.2): agents, execution policy, tasks, runs and run events. */
@Controller('v1')
export class RuntimeController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
    @Inject(BaselineCheckService) private readonly baselines: BaselineCheckService,
  ) {}

  private scope(req: AppRequest) {
    return { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
  }
  private ctx(req: AppRequest): Ctx {
    return { scope: this.scope(req), correlationId: req.correlationId };
  }

  private async create<S extends z.ZodType, R extends object>(
    req: AppRequest,
    raw: unknown,
    schema: S,
    status: number,
    run: (trx: Transaction<Schema>, ctx: Ctx, input: z.infer<S>) => Promise<R>,
  ) {
    const ctx = this.ctx(req);
    const input = parse(schema, raw);
    return runIdempotent(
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
      async (trx) => ({ status, body: (await run(trx, ctx, input)) as Record<string, unknown> }),
    );
  }

  @Post('companies/:companyId/agents')
  @HttpCode(201)
  @RequireAction('agent.manage')
  async createAgent(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    return send(
      res,
      await this.create(req, raw, AgentCreate, 201, (trx, ctx, input) =>
        this.runtime.createAgent(trx, ctx, companyId, input),
      ),
    );
  }

  @Get('companies/:companyId/agents')
  @RequireAction('run.read')
  listAgents(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.runtime.listAgents(this.scope(req), uuidParam('companyId', id));
  }

  @Get('agents/:agentId')
  @RequireAction('run.read')
  getAgent(@Req() req: AppRequest, @Param('agentId') id: string) {
    return this.runtime.getAgent(this.scope(req), uuidParam('agentId', id));
  }

  @Patch('agents/:agentId')
  @RequireAction('agent.manage')
  async updateAgent(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('agentId') id: string,
    @Body() raw: unknown,
  ) {
    const agentId = uuidParam('agentId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(AgentUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.runtime.updateAgent(this.ctx(req), agentId, expected, input),
    });
  }

  @Post('companies/:companyId/model-endpoints')
  @HttpCode(201)
  @RequireAction('policy.manage')
  async createEndpoint(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    return send(
      res,
      await this.create(req, raw, ModelEndpointCreate, 201, (trx, ctx, input) =>
        this.runtime.createEndpoint(trx, ctx, companyId, input),
      ),
    );
  }

  @Get('companies/:companyId/model-endpoints')
  @RequireAction('run.read')
  listEndpoints(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.runtime.listEndpoints(this.scope(req), uuidParam('companyId', id));
  }

  @Get('model-endpoints/:endpointId')
  @RequireAction('run.read')
  async getEndpoint(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('endpointId') id: string,
  ) {
    const e = await this.runtime.getEndpoint(this.scope(req), uuidParam('endpointId', id));
    res.setHeader('ETag', etagFor(e.version));
    return e;
  }

  @Patch('model-endpoints/:endpointId')
  @RequireAction('policy.manage')
  async updateEndpoint(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('endpointId') id: string,
    @Body() raw: unknown,
  ) {
    const endpointId = uuidParam('endpointId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(ModelEndpointUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.runtime.updateEndpoint(this.ctx(req), endpointId, expected, input),
    });
  }

  @Get('companies/:companyId/execution-policy')
  @RequireAction('run.read')
  async getPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
  ) {
    const p = await this.runtime.getPolicy(this.scope(req), uuidParam('companyId', id));
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Put('companies/:companyId/execution-policy')
  @RequireAction('policy.manage')
  async putPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const expected = ifMatch(req.header('if-match'));
    const p = await this.runtime.putPolicy(
      this.ctx(req),
      companyId,
      expected,
      parse(ExecutionPolicyUpdate, raw),
    );
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Post('projects/:projectId/tasks')
  @HttpCode(201)
  @RequireAction('task.write')
  async createTask(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    return send(
      res,
      await this.create(req, raw, TaskCreate, 201, (trx, ctx, input) =>
        this.runtime.createTask(trx, ctx, requireTenant(req).role, projectId, input),
      ),
    );
  }

  @Get('projects/:projectId/tasks')
  @RequireAction('project.read')
  listTasks(@Req() req: AppRequest, @Param('projectId') id: string, @Query() raw: unknown) {
    const q = parse(TaskListQuery, raw);
    const projectId = uuidParam('projectId', id);
    // ADR-0144: the Active and Finished views; the default keeps the creation-order listing.
    if (q.view !== 'created')
      return listTaskView(this.db, this.scope(req), projectId, this.cursors, {
        ...q,
        view: q.view,
      });
    return this.runtime.listTasks(this.scope(req), projectId, this.cursors, q.limit, q.cursor);
  }

  @Get('tasks/:taskId')
  @RequireAction('project.read')
  async getTask(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
  ) {
    const t = await this.runtime.getTask(this.scope(req), uuidParam('taskId', id));
    res.setHeader('ETag', etagFor(t.task.version));
    return t;
  }

  /** Run readiness (RUN-013): what a start with this agent would get, and what would stop it. */
  @Get('tasks/:taskId/run-preview')
  @RequireAction('run.read')
  previewRun(@Req() req: AppRequest, @Param('taskId') id: string, @Query() raw: unknown) {
    const q = parse(RunPreviewQuery, raw);
    return this.runtime.previewRun(
      this.scope(req),
      uuidParam('taskId', id),
      q.agentId,
      q.fromRunId,
    );
  }

  @Patch('tasks/:taskId')
  @RequireAction('task.write')
  async updateTask(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(TaskUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.runtime.updateTask(
        this.ctx(req),
        requireTenant(req).role,
        taskId,
        expected,
        input,
      ),
    });
  }

  @Post('tasks/:taskId/transitions')
  @HttpCode(200)
  @RequireAction('task.review')
  async transition(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    const expected = ifMatch(req.header('if-match'));
    const input = parse(TaskTransitionRequest, raw);
    return send(res, {
      status: 200,
      body: await this.runtime.transitionTask(
        this.ctx(req),
        taskId,
        expected,
        input.to,
        input.reason,
        {
          reviewedRunId: input.reviewedRunId,
          evidenceIds: input.evidenceIds,
          noEvidenceCited: input.noEvidenceCited,
          continueFrom: input.continueFrom,
          reviewedPullRequest: input.reviewedPullRequest,
          noPullRequestReviewed: input.noPullRequestReviewed,
          criterionAssessments: input.criterionAssessments,
          reviewedKnowledge: input.reviewedKnowledge,
        },
      ),
    });
  }

  /** ADR-0056: authorize one run in advance, started when the task's dependencies clear. */
  @Put('tasks/:taskId/run-intent')
  @RequireAction('run.start')
  async putRunIntent(@Req() req: AppRequest, @Param('taskId') id: string, @Body() raw: unknown) {
    const taskId = uuidParam('taskId', id);
    const expected = ifMatch(req.header('if-match'));
    return this.runtime.putRunIntent(this.ctx(req), taskId, expected, parse(RunIntentPut, raw));
  }

  /** ADR-0190: renew the pending authorization with its stored terms; only the expiry changes. */
  @Post('tasks/:taskId/run-intent/renew')
  @HttpCode(200)
  @RequireAction('run.start')
  async renewRunIntent(@Req() req: AppRequest, @Param('taskId') id: string, @Body() raw: unknown) {
    const taskId = uuidParam('taskId', id);
    const expected = ifMatch(req.header('if-match'));
    return this.runtime.renewRunIntent(this.ctx(req), taskId, expected, parse(RunIntentRenew, raw));
  }

  @Delete('tasks/:taskId/run-intent')
  @RequireAction('run.start')
  cancelRunIntent(@Req() req: AppRequest, @Param('taskId') id: string) {
    return this.runtime.cancelRunIntent(this.ctx(req), uuidParam('taskId', id));
  }

  @Post('tasks/:taskId/runs')
  @HttpCode(202)
  @RequireAction('run.start')
  async startRun(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    // ADR-0128: the provider head is read before the start transaction (no network call holds
    // the task lock); createRun re-checks every other fact of the check under the lock.
    const baselineCheckId = parse(RunStart, raw).baselineCheckId;
    const observedHeadSha = baselineCheckId
      ? await this.baselines.observedHead(this.scope(req), baselineCheckId)
      : null;
    const result = await this.create(req, raw, RunStart, 202, async (trx, ctx, input) => {
      // ADR-0114: the repository the person checked the task with must still be the task's.
      // Locked as createRun locks it, so a concurrent repository edit is ordered with this.
      if (input.expectedRepositoryId !== undefined) {
        const cur = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', taskId)
          .forUpdate()
          .executeTakeFirst();
        if (cur && cur.repository_id !== input.expectedRepositoryId)
          throw new DomainError(
            'precondition_failed',
            'The task’s repository changed since it was checked. Review the task and its repository, then start again.',
            { repositoryId: cur.repository_id },
          );
      }
      return this.runtime.createRun(trx, ctx, taskId, input.agentId, undefined, {
        testRepair: input.testRepair === true,
        publishOnlyIfGreen: input.publishOnlyIfGreen === true,
        repositoryChangeRequired: input.repositoryChangeRequired === true,
        ...(input.baselineCheckId
          ? { baseline: { checkId: input.baselineCheckId, observedHeadSha } }
          : {}),
        // ADR-0161: start from an unpublished terminal attempt's files, as shown.
        ...(input.startFrom ? { startFrom: input.startFrom } : {}),
      });
    });
    await this.runtime.dispatch(this.scope(req), result.body as never);
    return send(res, result);
  }

  @Get('agent-runs/:runId')
  @RequireAction('run.read')
  getRun(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.runtime.getRun(this.scope(req), uuidParam('runId', id));
  }

  @Get('agent-runs/:runId/review-feedback')
  @RequireAction('run.read')
  reviewFeedback(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.runtime.runReviewFeedback(this.scope(req), uuidParam('runId', id));
  }

  /** ADR-0107: the brief the run was queued with, compared with the task now. */
  @Get('agent-runs/:runId/brief')
  @RequireAction('run.read')
  brief(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.runtime.runBrief(this.scope(req), uuidParam('runId', id));
  }

  @Post('agent-runs/:runId/cancel')
  @HttpCode(202)
  @RequireAction('run.start')
  cancel(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.runtime.cancelRun(this.ctx(req), uuidParam('runId', id));
  }
}
