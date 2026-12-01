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
  ObjectiveCreate,
  ObjectiveUpdate,
  TaskDependencyCandidateQuery,
  TaskDependencyCreate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { WorkService, type Ctx } from './work.service.js';

/** Objectives and generic task dependencies (PRD ORG-003). Every route is tenant-scoped. */
@Controller('v1')
export class WorkController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(WorkService) private readonly work: WorkService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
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

  @Post('companies/:companyId/objectives')
  @HttpCode(201)
  @RequireAction('objective.write')
  createObjective(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    return this.create(req, res, raw, ObjectiveCreate, (trx, ctx, input) =>
      this.work.createObjective(trx, ctx, companyId, input),
    );
  }

  @Get('companies/:companyId/objectives')
  @RequireAction('company.read')
  listObjectives(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.work.listObjectives(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Get('objectives/:objectiveId')
  @RequireAction('company.read')
  async getObjective(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('objectiveId') id: string,
  ) {
    const d = await this.work.getObjective(this.ctx(req).scope, uuidParam('objectiveId', id));
    res.setHeader('ETag', etagFor(d.objective.version));
    return d;
  }

  @Patch('objectives/:objectiveId')
  @RequireAction('objective.write')
  async updateObjective(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('objectiveId') id: string,
    @Body() raw: unknown,
  ) {
    const objectiveId = uuidParam('objectiveId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(ObjectiveUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.work.updateObjective(this.ctx(req), objectiveId, expected, input),
    });
  }

  @Post('tasks/:taskId/dependencies')
  @HttpCode(201)
  @RequireAction('task.write')
  addDependency(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    return this.create(req, res, raw, TaskDependencyCreate, (trx, ctx, input) =>
      this.work.addDependency(trx, ctx, taskId, input),
    );
  }

  /** Tasks of the same company this task may wait for: the dependency picker (ADR-0100). */
  @Get('tasks/:taskId/dependency-candidates')
  @RequireAction('task.write')
  dependencyCandidates(@Req() req: AppRequest, @Param('taskId') id: string, @Query() raw: unknown) {
    return this.work.dependencyCandidates(
      this.ctx(req).scope,
      this.cursors,
      uuidParam('taskId', id),
      parse(TaskDependencyCandidateQuery, raw),
    );
  }

  @Delete('tasks/:taskId/dependencies/:dependsOnTaskId')
  @HttpCode(204)
  @RequireAction('task.write')
  async removeDependency(
    @Req() req: AppRequest,
    @Param('taskId') id: string,
    @Param('dependsOnTaskId') on: string,
  ) {
    await this.work.removeDependency(
      this.ctx(req),
      uuidParam('taskId', id),
      uuidParam('dependsOnTaskId', on),
    );
  }
}
