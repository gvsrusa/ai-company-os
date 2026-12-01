import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import {
  WorkerPoolCreate,
  WorkerPoolHeartbeat,
  WorkerPoolJobFailure,
  WorkerPoolJobRenew,
  WorkerPoolJobResult,
  WorkerPoolJobStopped,
  WorkerPoolLease,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB, POOL_HEARTBEAT_LIMITER } from '../tokens.js';
import type { RateLimiter } from '../common/rate-limiter.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { send } from '../common/http.js';
import { Public } from '../identity/auth.guard.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';
import type { Ctx } from './runtime.service.js';
import { WorkerPoolsService } from './pools.service.js';

/** Private outbound-only worker pools (RUN-012, ADR-0035; HTTPS jobs ADR-0046). */
@Controller('v1')
export class WorkerPoolsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(WorkerPoolsService) private readonly pools: WorkerPoolsService,
    @Inject(POOL_HEARTBEAT_LIMITER)
    private readonly limiter: { ip: RateLimiter; pool: RateLimiter },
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
    // 1. Every request first consumes its client address's bucket (high ceiling, so many pools
    //    behind one NAT or load balancer fit), whatever token it carries: rotating fake tokens
    //    cannot buy fresh buckets. Malformed tokens are then refused before any database work.
    this.limiter.ip.consume(`pool-heartbeat-ip:${req.ip ?? 'unknown'}`);
    const result = await this.pools.heartbeat(req.header('authorization'), () =>
      parse(WorkerPoolHeartbeat, raw),
    );
    // 2. A per-pool bucket, keyed only after the token matched an active pool: the map is
    //    bounded by the number of real pools, never by what callers send.
    this.limiter.pool.consume(`pool-heartbeat:${result.poolId}`);
    return result;
  }

  /**
   * Job endpoints (ADR-0046), authenticated only by the pool token. Every request first consumes
   * its client address's bucket, as for the heartbeat; a lease also consumes the pool's own
   * bucket once the token matched (renew, result and fail need a live lease of the pool, so they
   * are bounded by leases).
   */
  @Public()
  @NoTenant()
  @Post('worker-pools/jobs/lease')
  async lease(@Req() req: AppRequest, @Res() res: Response, @Body() raw: unknown) {
    res.setHeader('Cache-Control', 'no-store');
    this.limiter.ip.consume(`pool-heartbeat-ip:${req.ip ?? 'unknown'}`);
    // A client that gives up stops the long-poll at the next database poll.
    const gone = new AbortController();
    res.once('close', () => gone.abort());
    const job = await this.pools.lease(
      req.header('authorization'),
      () => parse(WorkerPoolLease, raw),
      (poolId) => this.limiter.pool.consume(`pool-jobs:${poolId}`),
      gone.signal,
    );
    if (!job) return res.status(204).end();
    return res.status(200).json(job);
  }

  @Public()
  @NoTenant()
  @Post('worker-pools/jobs/:jobId/renew')
  @HttpCode(200)
  async renew(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('jobId') id: string,
    @Body() raw: unknown,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    this.limiter.ip.consume(`pool-heartbeat-ip:${req.ip ?? 'unknown'}`);
    const jobId = uuidParam('jobId', id);
    const r = await this.pools.report(req.header('authorization'), jobId, () => ({
      kind: 'renew',
      leaseId: parse(WorkerPoolJobRenew, raw).leaseId,
    }));
    return { leaseExpiresAt: r.leaseExpiresAt };
  }

  @Public()
  @NoTenant()
  @Post('worker-pools/jobs/:jobId/result')
  @HttpCode(204)
  async result(@Req() req: AppRequest, @Param('jobId') id: string, @Body() raw: unknown) {
    this.limiter.ip.consume(`pool-heartbeat-ip:${req.ip ?? 'unknown'}`);
    const jobId = uuidParam('jobId', id);
    await this.pools.report(req.header('authorization'), jobId, () => ({
      kind: 'complete',
      ...parse(WorkerPoolJobResult, raw),
    }));
  }

  /**
   * ADR-0162: a worker's report that it stopped one attempt. Bounded like the other job
   * endpoints (address bucket first) and by attempts: at most one report stands per attempt.
   */
  @Public()
  @NoTenant()
  @Post('worker-pools/jobs/:jobId/stopped')
  @HttpCode(200)
  async stopped(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('jobId') id: string,
    @Body() raw: unknown,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    this.limiter.ip.consume(`pool-heartbeat-ip:${req.ip ?? 'unknown'}`);
    const jobId = uuidParam('jobId', id);
    return this.pools.stopped(req.header('authorization'), jobId, () =>
      parse(WorkerPoolJobStopped, raw),
    );
  }

  @Public()
  @NoTenant()
  @Post('worker-pools/jobs/:jobId/fail')
  @HttpCode(204)
  async fail(@Req() req: AppRequest, @Param('jobId') id: string, @Body() raw: unknown) {
    this.limiter.ip.consume(`pool-heartbeat-ip:${req.ip ?? 'unknown'}`);
    const jobId = uuidParam('jobId', id);
    await this.pools.report(req.header('authorization'), jobId, () => ({
      kind: 'fail',
      ...parse(WorkerPoolJobFailure, raw),
    }));
  }
}
