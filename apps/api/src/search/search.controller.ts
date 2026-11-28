import { Controller, Get, Inject, Query, Req } from '@nestjs/common';
import { SearchQuery } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse } from '../common/validation.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { SearchService } from './search.service.js';

/** Find any work record the caller may open, for the command palette (ADR-0052). */
@Controller('v1')
export class SearchController {
  constructor(@Inject(SearchService) private readonly search: SearchService) {}

  @Get('tenants/:tenantId/search')
  @RequireAction('company.read')
  find(@Req() req: AppRequest, @Query() raw: unknown) {
    const tenant = requireTenant(req);
    return this.search.search(
      { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      tenant.role,
      parse(SearchQuery, raw),
    );
  }
}
