import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { PushSubscriptionCreate } from '@aicos/contracts';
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
  constructor(@Inject(NotificationsService) private readonly svc: NotificationsService) {}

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

  @Delete(':subscriptionId')
  @RequireAction('tenant.read')
  @HttpCode(204)
  async remove(@Req() req: AppRequest, @Param('subscriptionId') id: string) {
    await this.svc.remove(scope(req), uuidParam('subscriptionId', id));
  }
}
