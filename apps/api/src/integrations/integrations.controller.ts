import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import {
  ConnectionQuery,
  ConnectionToolPolicy,
  DataExportRequest,
  EventRedeliveryCreate,
  EventSubscriptionCreate,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { IntegrationsService, type Ctx } from './integrations.service.js';

/** Integration lifecycle, read-only database connector, exports and event subscriptions (ADR-0036). */
@Controller('v1')
export class IntegrationsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(IntegrationsService) private readonly svc: IntegrationsService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      role: tenant.role,
      correlationId: req.correlationId,
    };
  }

  @Post('connections/:connectionId/revoke')
  @HttpCode(200)
  @RequireAction('integration.manage')
  async revoke(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('connectionId') id: string,
  ) {
    const c = await this.svc.revokeConnection(
      this.ctx(req),
      uuidParam('connectionId', id),
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Put('connections/:connectionId/tool-policy')
  @HttpCode(200)
  @RequireAction('integration.manage')
  async toolPolicy(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('connectionId') id: string,
    @Body() raw: unknown,
  ) {
    const connectionId = uuidParam('connectionId', id);
    const expected = expectedVersion(req.header('if-match'));
    const c = await this.svc.setToolPolicy(
      this.ctx(req),
      connectionId,
      expected,
      parse(ConnectionToolPolicy, raw),
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Post('connections/:connectionId/query')
  @HttpCode(200)
  @RequireAction('integration.query')
  query(@Req() req: AppRequest, @Param('connectionId') id: string, @Body() raw: unknown) {
    const connectionId = uuidParam('connectionId', id);
    return this.svc.query(this.ctx(req), connectionId, parse(ConnectionQuery, raw).query);
  }

  @Post('connections/:connectionId/exports')
  @HttpCode(201)
  @RequireAction('approval.request')
  async exportData(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('connectionId') id: string,
    @Body() raw: unknown,
  ) {
    const connectionId = uuidParam('connectionId', id);
    const ctx = this.ctx(req);
    const input = parse(DataExportRequest, raw);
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
        body: await this.svc.requestExport(trx, ctx, connectionId, input),
      }),
    );
    return send(res, r);
  }

  @Post('companies/:companyId/event-subscriptions')
  @HttpCode(201)
  @RequireAction('integration.manage')
  async createSubscription(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = this.ctx(req);
    const input = parse(EventSubscriptionCreate, raw);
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
        body: await this.svc.createSubscription(trx, ctx, companyId, input),
      }),
    );
    return send(res, r);
  }

  @Get('companies/:companyId/event-subscriptions')
  @RequireAction('catalog.read')
  listSubscriptions(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.svc.listSubscriptions(this.ctx(req).scope, uuidParam('companyId', id));
  }

  /** Owner/admin: deliver a dead-lettered event again (a new round; idempotent by key). */
  @Post('event-subscriptions/:subscriptionId/redeliveries')
  @HttpCode(201)
  @RequireAction('integration.manage')
  async redeliver(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('subscriptionId') id: string,
    @Body() raw: unknown,
  ) {
    const subscriptionId = uuidParam('subscriptionId', id);
    const ctx = this.ctx(req);
    const input = parse(EventRedeliveryCreate, raw);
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
        body: await this.svc.redeliver(trx, ctx, subscriptionId, input.eventId),
      }),
    );
    return send(res, r);
  }

  @Post('event-subscriptions/:subscriptionId/revoke')
  @HttpCode(200)
  @RequireAction('integration.manage')
  async revokeSubscription(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('subscriptionId') id: string,
  ) {
    const s = await this.svc.revokeSubscription(
      this.ctx(req),
      uuidParam('subscriptionId', id),
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }

  @Get('event-subscriptions/:subscriptionId/deliveries')
  @RequireAction('catalog.read')
  deliveries(@Req() req: AppRequest, @Param('subscriptionId') id: string) {
    return this.svc.deliveries(this.ctx(req).scope, uuidParam('subscriptionId', id));
  }
}
