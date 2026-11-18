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
import { TrackerConflictResolve, TrackerLinkCreate, TrackerLinkUpdate } from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { priorIdempotent, runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { ActorCtx } from '../common/actor-tx.js';
import { TrackersService } from './trackers.service.js';

const ctxOf = (req: AppRequest): ActorCtx => ({
  scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
  correlationId: req.correlationId,
});

/**
 * Task ↔ GitHub issue links, on-demand sync and conflict resolution (WORK-003, INT-006;
 * ADR-0042). `issues` webhooks only flag links for sync; syncing runs as the calling member.
 */
@Controller('v1')
export class TrackersController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TrackersService) private readonly trackers: TrackersService,
  ) {}

  @Post('tasks/:taskId/tracker-link')
  @HttpCode(201)
  @RequireAction('task.write')
  async link(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    const ctx = ctxOf(req);
    const input = parse(TrackerLinkCreate, raw);
    const idem = {
      userId: ctx.scope.userId,
      key: req.header('idempotency-key'),
      method: 'POST',
      path: req.path,
      tenantId: ctx.scope.tenantId,
      body: input,
    };
    // A retried request must not open a second issue: replay before touching GitHub.
    const prior = await priorIdempotent(this.db, idem);
    if (prior) return send(res, prior);
    const prepared = await this.trackers.prepareLink(ctx, taskId, input);
    let r;
    try {
      r = await runIdempotent(
        this.db,
        (f) => withTenantTx(this.db, ctx.scope, f),
        idem,
        async (trx) => ({
          status: 201,
          body: await this.trackers.createLink(trx, ctx, taskId, input, prepared),
        }),
      );
    } catch (e) {
      // The issue was opened but no link was stored: record it and close it (best effort).
      if (prepared.taskVersion !== null)
        await this.trackers.orphanedIssue(ctx, taskId, input, prepared.issue, e);
      throw e;
    }
    return send(res, r);
  }

  @Get('tasks/:taskId/tracker-link')
  @RequireAction('project.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
  ) {
    const l = await this.trackers.linkForTask(ctxOf(req).scope, uuidParam('taskId', id));
    res.setHeader('ETag', etagFor(l.version));
    return l;
  }

  @Patch('tracker-links/:linkId')
  @RequireAction('task.write')
  async update(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('linkId') id: string,
    @Body() raw: unknown,
  ) {
    const l = await this.trackers.updateLink(
      ctxOf(req),
      uuidParam('linkId', id),
      expectedVersion(req.header('if-match')),
      parse(TrackerLinkUpdate, raw).conflictPolicy,
    );
    res.setHeader('ETag', etagFor(l.version));
    return l;
  }

  @Post('tracker-links/:linkId/sync')
  @HttpCode(200)
  @RequireAction('task.write')
  sync(@Req() req: AppRequest, @Param('linkId') id: string) {
    return this.trackers.sync(ctxOf(req), uuidParam('linkId', id));
  }

  @Get('tracker-links/:linkId/conflicts')
  @RequireAction('project.read')
  conflicts(@Req() req: AppRequest, @Param('linkId') id: string) {
    return this.trackers.conflicts(ctxOf(req).scope, uuidParam('linkId', id));
  }

  @Post('tracker-conflicts/:conflictId/resolve')
  @HttpCode(200)
  @RequireAction('tracker.resolve')
  async resolve(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('conflictId') id: string,
    @Body() raw: unknown,
  ) {
    const c = await this.trackers.resolve(
      ctxOf(req),
      uuidParam('conflictId', id),
      expectedVersion(req.header('if-match')),
      parse(TrackerConflictResolve, raw).side,
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }
}
