import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { ChangeReviewCreate, ChangesQuery } from '@aicos/contracts';
import { CURSORS } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import type { CursorCodec } from '../common/cursor.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { ChangesService } from './changes.service.js';

/** Company "Changes since": a catch-up across the company's projects (ADR-0110). */
@Controller('v1')
export class ChangesController {
  constructor(
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(ChangesService) private readonly changes: ChangesService,
  ) {}

  @Get('companies/:companyId/changes')
  @RequireAction('project.read')
  list(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    return this.changes.company(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('companyId', id),
      this.cursors,
      parse(ChangesQuery, raw),
    );
  }

  /**
   * ADR-0135: mark exactly the entries of one page (its `reviewToken`) reviewed for the caller.
   * Any role that can read the feed; it changes nothing but the caller's own marks.
   */
  @Post('companies/:companyId/changes/reviews')
  @HttpCode(200)
  @RequireAction('project.read')
  review(@Req() req: AppRequest, @Param('companyId') id: string, @Body() raw: unknown) {
    return this.changes.review(
      { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      uuidParam('companyId', id),
      this.cursors,
      parse(ChangeReviewCreate, raw ?? {}),
    );
  }
}
