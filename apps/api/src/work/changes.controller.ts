import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { ChangesQuery } from '@aicos/contracts';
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
}
