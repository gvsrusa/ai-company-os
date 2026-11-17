import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { WorkerPoolCreate, WorkerPoolHeartbeat } from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { send } from '../common/http.js';
import { Public } from '../identity/auth.guard.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';
import type { Ctx } from './runtime.service.js';
import { WorkerPoolsService } from './pools.service.js';

/** Private outbound-only worker pools (RUN-012, ADR-0035). */
@Controller('v1')
export class WorkerPoolsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(WorkerPoolsService) private readonly pools: WorkerPoolsService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  @Post('companies/:companyId/worker-pools')
  @HttpCode(201)
  @RequireAction('policy.manage')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const input = parse(WorkerPoolCreate, raw);
    const ctx = this.ctx(req);
    res.setHeader('Cache-Control', 'no-store');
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
        // The token is shown once: a replay answers without it (it is never stored).
        stored: (body) => ({ ...body, token: null }),
      },
      async (trx) => ({ status: 201, body: await this.pools.create(trx, ctx, companyId, input) }),
    );
    return send(res, r);
  }

  @Get('companies/:companyId/worker-pools')
  @RequireAction('run.read')
  list(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.pools.list(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Get('worker-pools/:poolId')
  @RequireAction('run.read')
  get(@Req() req: AppRequest, @Param('poolId') id: string) {
    return this.pools.get(this.ctx(req).scope, uuidParam('poolId', id));
  }

  @Post('worker-pools/:poolId/revoke')
  @HttpCode(200)
  @RequireAction('policy.manage')
  revoke(@Req() req: AppRequest, @Param('poolId') id: string) {
    return this.pools.revoke(this.ctx(req), uuidParam('poolId', id));
  }

  /** Private worker heartbeat; authenticated only by `Authorization: Bearer <pool token>`. */
  @Public()
  @NoTenant()
  @Post('worker-pools/heartbeat')
  @HttpCode(200)
  async heartbeat(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() raw: unknown,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    // The token is checked before the body, so an unauthenticated caller learns nothing more.
    return this.pools.heartbeat(req.header('authorization'), () => parse(WorkerPoolHeartbeat, raw));
  }
}
