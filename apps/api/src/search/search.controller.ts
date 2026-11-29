import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import { ProjectRequirementSearchQuery, SearchQuery } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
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

  /** ADR-0108: one project's requirements by key or statement (the plan form's picker). */
  @Get('projects/:projectId/requirement-search')
  @RequireAction('project.read')
  projectRequirements(
    @Req() req: AppRequest,
    @Param('projectId') id: string,
    @Query() raw: unknown,
  ) {
    const tenant = requireTenant(req);
    return this.search.projectRequirements(
      { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      uuidParam('projectId', id),
      parse(ProjectRequirementSearchQuery, raw),
    );
  }
}
