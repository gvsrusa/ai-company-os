import { Controller, Get, Inject, Param, Query, Req } from '@nestjs/common';
import {
  FileWriteSearchQuery,
  ProjectRequirementSearchQuery,
  ReviewQuestionSearchQuery,
  RunSearchQuery,
  SearchQuery,
  SignalSearchQuery,
} from '@aicos/contracts';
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

  /**
   * ADR-0146: the explicit run finder: runs across the tenant's projects by task title, recorded
   * state or both, optionally kept to one recorded project. Under the run pages' own read.
   */
  @Get('tenants/:tenantId/run-search')
  @RequireAction('run.read')
  runs(@Req() req: AppRequest, @Query() raw: unknown) {
    const tenant = requireTenant(req);
    return this.search.findRuns(
      { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      parse(RunSearchQuery, raw),
    );
  }

  /**
   * ADR-0149: the explicit signal finder: signal occurrences by exact id or reported title,
   * kept to a company, status and/or severity. Under the signal page's own read.
   */
  @Get('tenants/:tenantId/signal-search')
  @RequireAction('project.read')
  signals(@Req() req: AppRequest, @Query() raw: unknown) {
    const tenant = requireTenant(req);
    return this.search.findSignals(
      { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      parse(SignalSearchQuery, raw),
    );
  }

  /**
   * ADR-0157: the Files written finder: runs by a path they wrote, one row per run and path,
   * optionally kept to one project or repository. Under the run pages' own read.
   */
  @Get('tenants/:tenantId/file-search')
  @RequireAction('run.read')
  fileWrites(@Req() req: AppRequest, @Query() raw: unknown) {
    const tenant = requireTenant(req);
    return this.search.findFileWrites(
      { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      parse(FileWriteSearchQuery, raw),
    );
  }

  /**
   * ADR-0178: review questions and answers by their stored text, optionally kept to one project
   * and status. Under the task discussion's own read (`GET /v1/tasks/:taskId/review-questions`).
   */
  @Get('tenants/:tenantId/review-question-search')
  @RequireAction('project.read')
  reviewQuestions(@Req() req: AppRequest, @Query() raw: unknown) {
    const tenant = requireTenant(req);
    return this.search.findReviewQuestions(
      { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      parse(ReviewQuestionSearchQuery, raw),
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
