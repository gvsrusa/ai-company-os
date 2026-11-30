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
  KnowledgeCreate,
  KnowledgeIngestFailureQuery,
  KnowledgeInvalidate,
  KnowledgeAcceptedWorkQuery,
  KnowledgeAcceptedWorkReviewCreate,
  KnowledgeReceiptsQuery,
  KnowledgeSearchQuery,
  KnowledgeUpdate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { KnowledgeService, type Ctx } from './knowledge.service.js';
import { KnowledgeIngestService } from './knowledge-ingest.service.js';
import { KnowledgeReceiptsService } from './knowledge-receipts.service.js';

/** Company knowledge: record, read, search, supersede and invalidate (KNW-001..003, 008, 009). */
@Controller('v1')
export class KnowledgeController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(KnowledgeService) private readonly knowledge: KnowledgeService,
    @Inject(KnowledgeIngestService) private readonly ingest: KnowledgeIngestService,
    @Inject(KnowledgeReceiptsService) private readonly receipts: KnowledgeReceiptsService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Post('companies/:companyId/knowledge')
  @HttpCode(201)
  @RequireAction('knowledge.write')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = this.ctx(req);
    const input = parse(KnowledgeCreate, raw);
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
        body: await this.knowledge.create(trx, ctx, companyId, input),
      }),
    );
    return send(res, result);
  }

  @Get('companies/:companyId/knowledge/search')
  @RequireAction('knowledge.read')
  search(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    const ctx = this.ctx(req);
    return this.knowledge.search(
      ctx.scope,
      ctx.role,
      uuidParam('companyId', id),
      parse(KnowledgeSearchQuery, raw),
    );
  }

  /** Automatic ingestion that failed (KNW-005); the triggering operations still succeeded. */
  @Get('companies/:companyId/knowledge/ingest-failures')
  @RequireAction('knowledge.read')
  failures(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    const ctx = this.ctx(req);
    return this.ingest.failures(
      ctx.scope,
      uuidParam('companyId', id),
      parse(KnowledgeIngestFailureQuery, raw).limit,
    );
  }

  /**
   * ADR-0124: rebuilds a task's missing acceptance summary from the acceptance's immutable
   * records. Deduplicated by the acceptance: a retry answers `already_present`.
   */
  @Post('knowledge/ingest-failures/:failureId/rebuild')
  @HttpCode(200)
  @RequireAction('knowledge.write')
  rebuild(@Req() req: AppRequest, @Param('failureId') id: string) {
    return this.ingest.rebuildSummary(this.ctx(req), uuidParam('failureId', id));
  }

  @Get('knowledge/:knowledgeId')
  @RequireAction('knowledge.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('knowledgeId') id: string,
  ) {
    const ctx = this.ctx(req);
    const item = await this.knowledge.get(ctx.scope, ctx.role, uuidParam('knowledgeId', id));
    res.setHeader('ETag', etagFor(item.version));
    return item;
  }

  /** ADR-0160: the runs a knowledge_search call returned exactly this version to. */
  @Get('knowledge/:knowledgeId/receipts')
  @RequireAction('knowledge.read')
  versionReceipts(@Req() req: AppRequest, @Param('knowledgeId') id: string, @Query() raw: unknown) {
    return this.receipts.version(
      this.ctx(req).scope,
      uuidParam('knowledgeId', id),
      parse(KnowledgeReceiptsQuery, raw ?? {}),
    );
  }

  /** ADR-0173: acceptances whose reviewed run received this version before its correction. */
  @Get('knowledge/:knowledgeId/accepted-work')
  @RequireAction('knowledge.read')
  acceptedWork(@Req() req: AppRequest, @Param('knowledgeId') id: string, @Query() raw: unknown) {
    return this.receipts.acceptedWork(
      this.ctx(req).scope,
      uuidParam('knowledgeId', id),
      parse(KnowledgeAcceptedWorkQuery, raw ?? {}),
    );
  }

  /**
   * ADR-0176: a teammate's decision on one accepted-work row (no change needed, or a follow-up
   * task). 201 when recorded; 200 with the existing decision when someone decided first.
   */
  @Post('knowledge/:knowledgeId/accepted-work/reviews')
  @RequireAction('task.write')
  async reviewAcceptedWork(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('knowledgeId') id: string,
    @Body() raw: unknown,
  ) {
    const knowledgeId = uuidParam('knowledgeId', id);
    const input = parse(KnowledgeAcceptedWorkReviewCreate, raw);
    return send(res, await this.receipts.decide(this.ctx(req), knowledgeId, input));
  }

  /**
   * ADR-0181: the accepted work and knowledge correction a follow-up task was created to review,
   * when the reader may see the whole lineage (otherwise `origin: null`, no hint).
   */
  @Get('tasks/:taskId/knowledge-origin')
  @RequireAction('project.read')
  taskOrigin(@Req() req: AppRequest, @Param('taskId') id: string) {
    return this.receipts.taskOrigin(this.ctx(req).scope, uuidParam('taskId', id));
  }

  /** ADR-0160: the item versions this run's knowledge_search calls returned to it. */
  @Get('agent-runs/:runId/knowledge-received')
  @RequireAction('run.read')
  runReceipts(@Req() req: AppRequest, @Param('runId') id: string, @Query() raw: unknown) {
    return this.receipts.run(
      this.ctx(req).scope,
      uuidParam('runId', id),
      parse(KnowledgeReceiptsQuery, raw ?? {}),
    );
  }

  /** ADR-0166: received versions corrected since (the review notice on the task page). */
  @Get('agent-runs/:runId/knowledge-changes')
  @RequireAction('run.read')
  runChanges(@Req() req: AppRequest, @Param('runId') id: string) {
    return this.receipts.changes(this.ctx(req).scope, uuidParam('runId', id));
  }

  @Patch('knowledge/:knowledgeId')
  @RequireAction('knowledge.write')
  async update(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('knowledgeId') id: string,
    @Body() raw: unknown,
  ) {
    const knowledgeId = uuidParam('knowledgeId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(KnowledgeUpdate, raw);
    return send(res, {
      status: 200,
      body: await this.knowledge.update(this.ctx(req), knowledgeId, expected, input),
    });
  }

  @Post('knowledge/:knowledgeId/invalidate')
  @HttpCode(200)
  @RequireAction('knowledge.write')
  async invalidate(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('knowledgeId') id: string,
    @Body() raw: unknown,
  ) {
    const knowledgeId = uuidParam('knowledgeId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(KnowledgeInvalidate, raw);
    return send(res, {
      status: 200,
      body: await this.knowledge.invalidate(this.ctx(req), knowledgeId, expected, input.reason),
    });
  }
}
