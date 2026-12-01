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
import {
  ListQuery,
  PushSubscriptionCreate,
  PushSubscriptionPause,
  PushSubscriptionUpdate,
} from '@aicos/contracts';
import { CURSORS } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { NotificationsService } from './notifications.service.js';

const scope = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});

/**
 * The caller's browser push subscriptions (ADR-0058). Tenant scope comes from the verified
 * X-Tenant-Id header (TenantGuard), never from the body; any active member may opt in.
 */
@Controller('v1/me/push-subscriptions')
export class NotificationsController {
  constructor(
    @Inject(NotificationsService) private readonly svc: NotificationsService,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  @Get()
  @RequireAction('tenant.read')
  list(@Req() req: AppRequest) {
    return this.svc.list(scope(req));
  }

  /** 201 for a new browser; 200 when this browser's subscription was updated. */
  @Post()
  @RequireAction('tenant.read')
  async upsert(
    @Req() req: AppRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) res: Response,
  ) {
    const r = await this.svc.upsert(scope(req), parse(PushSubscriptionCreate, body));
    res.status(r.created ? 201 : 200);
    return r.subscription;
  }

  /** ADR-0141: rename one of the caller's own browsers ("My notification devices"). */
  @Patch(':subscriptionId')
  @RequireAction('tenant.read')
  relabel(@Req() req: AppRequest, @Param('subscriptionId') id: string, @Body() body: unknown) {
    return this.svc.relabel(
      scope(req),
      uuidParam('subscriptionId', id),
      parse(PushSubscriptionUpdate, body),
    );
  }

  /** ADR-0193: pause one of the caller's own browsers until an absolute time. */
  @Put(':subscriptionId/pause')
  @RequireAction('tenant.read')
  pause(@Req() req: AppRequest, @Param('subscriptionId') id: string, @Body() body: unknown) {
    return this.svc.pause(
      scope(req),
      uuidParam('subscriptionId', id),
      parse(PushSubscriptionPause, body),
    );
  }

  /** ADR-0193: resume one of the caller's own browsers now (200 with the device). */
  @Delete(':subscriptionId/pause')
  @RequireAction('tenant.read')
  resume(@Req() req: AppRequest, @Param('subscriptionId') id: string) {
    return this.svc.resume(scope(req), uuidParam('subscriptionId', id));
  }

  /** ADR-0150: one of the caller's own browsers' recent deliveries, newest first, paged. */
  @Get(':subscriptionId/deliveries')
  @RequireAction('tenant.read')
  deliveries(@Req() req: AppRequest, @Param('subscriptionId') id: string, @Query() raw: unknown) {
    const q = parse(ListQuery, raw);
    return this.svc.deliveries(
      scope(req),
      uuidParam('subscriptionId', id),
      this.cursors,
      q.limit,
      q.cursor,
    );
  }

  /**
   * ADR-0153: whether one recorded delivery still stands for work the caller can do now, and the
   * queue's destination for it. Resolved on demand; sends nothing.
   */
  @Get(':subscriptionId/deliveries/:deliveryId/action')
  @RequireAction('tenant.read')
  action(
    @Req() req: AppRequest,
    @Param('subscriptionId') id: string,
    @Param('deliveryId') deliveryId: string,
  ) {
    return this.svc.action(
      scope(req),
      uuidParam('subscriptionId', id),
      uuidParam('deliveryId', deliveryId),
    );
  }

  /** Revokes any one of the caller's own browsers in this tenant (ADR-0141). */
  @Delete(':subscriptionId')
  @RequireAction('tenant.read')
  @HttpCode(204)
  async remove(@Req() req: AppRequest, @Param('subscriptionId') id: string) {
    await this.svc.remove(scope(req), uuidParam('subscriptionId', id));
  }
}
