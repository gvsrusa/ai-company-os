import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import {
  ListQuery,
  ProjectCreate,
  ProjectUpdate,
  type Project,
  type ProjectPage,
} from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB, CURSORS } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { CursorCodec } from '../common/cursor.js';
import { ProjectsService } from './projects.service.js';

const scopeOf = (req: AppRequest) => ({
  userId: requireActor(req).userId,
  tenantId: requireTenant(req).tenantId,
});

@Controller('v1')
export class ProjectsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  @Post('companies/:companyId/projects')
  @HttpCode(201)
  @RequireAction('project.create')
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const scope = scopeOf(req);
    const input = parse(ProjectCreate, raw);
    const result = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, scope, fn),
      {
        userId: scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: scope.tenantId,
        body: input,
      },
      async (trx) => ({
        status: 201,
        body: await this.projects.create(
          trx,
          { scope, correlationId: req.correlationId },
          companyId,
          input,
        ),
      }),
    );
    return send(res, result);
  }

  @Get('companies/:companyId/projects')
  @RequireAction('project.read')
  async list(
    @Req() req: AppRequest,
    @Param('companyId') id: string,
    @Query() raw: unknown,
  ): Promise<ProjectPage> {
    const q = parse(ListQuery, raw);
    return this.projects.list(
      scopeOf(req),
      uuidParam('companyId', id),
      this.cursors,
      q.limit,
      q.cursor,
    );
  }

  @Get('projects/:projectId')
  @RequireAction('project.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
  ): Promise<Project> {
    const p = await this.projects.get(scopeOf(req), uuidParam('projectId', id));
    res.setHeader('ETag', etagFor(p.version));
    return p;
  }

  @Patch('projects/:projectId')
  @RequireAction('project.update')
  async update(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(ProjectUpdate, raw);
    const p = await this.projects.update(
      { scope: scopeOf(req), correlationId: req.correlationId },
      projectId,
      expected,
      input,
    );
    return send(res, { status: 200, body: p });
  }
}
