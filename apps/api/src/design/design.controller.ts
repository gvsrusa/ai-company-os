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
import type { Kysely, Transaction } from 'kysely';
import {
  DesignImplReviewCreate,
  DesignImplReviewDecision,
  DesignSystemCreate,
  DesignSystemVersionCreate,
  ProjectDesignSystemUpdate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import type { Ctx } from './design.service.js';
import { DesignSystemService } from './design-system.service.js';
import { ImplReviewService } from './impl-review.service.js';

/** If-Match for a record that may not exist yet: "0" means "create it". */
function versionOrZero(header: string | undefined): number {
  if (header === undefined || header.trim() === '')
    throw new DomainError(
      'precondition_required',
      'If-Match with the current version ETag is required.',
    );
  const m = /^"(0|[1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

/** Design systems (DES-005) and implemented-UI review (DES-006, DES-008). */
@Controller('v1')
export class DesignController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(DesignSystemService) private readonly systems: DesignSystemService,
    @Inject(ImplReviewService) private readonly impl: ImplReviewService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  private create<T extends Record<string, unknown>>(
    req: AppRequest,
    res: Response,
    body: unknown,
    exec: (trx: Transaction<Schema>) => Promise<T>,
  ) {
    const ctx = this.ctx(req);
    return runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, ctx.scope, fn),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body,
      },
      async (trx) => ({ status: 201, body: await exec(trx) }),
    ).then((r) => send(res, r));
  }

  @Post('companies/:companyId/design-systems')
  @HttpCode(201)
  @RequireAction('design.write')
  createSystem(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const input = parse(DesignSystemCreate, raw);
    return this.create(req, res, input, (trx) =>
      this.systems.create(trx, this.ctx(req), companyId, input),
    );
  }

  @Get('companies/:companyId/design-systems')
  @RequireAction('company.read')
  listSystems(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.systems.list(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Get('design-systems/:designSystemId')
  @RequireAction('company.read')
  getSystem(@Req() req: AppRequest, @Param('designSystemId') id: string) {
    return this.systems.detail(this.ctx(req).scope, uuidParam('designSystemId', id));
  }

  @Post('design-systems/:designSystemId/versions')
  @HttpCode(201)
  @RequireAction('design.write')
  publishVersion(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('designSystemId') id: string,
    @Body() raw: unknown,
  ) {
    const systemId = uuidParam('designSystemId', id);
    const input = parse(DesignSystemVersionCreate, raw);
    return this.create(req, res, input, (trx) =>
      this.systems.publish(trx, this.ctx(req), systemId, input),
    );
  }

  @Get('projects/:projectId/design-system')
  @RequireAction('project.read')
  async getAdoption(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
  ) {
    const a = await this.systems.projectDesignSystem(
      this.ctx(req).scope,
      uuidParam('projectId', id),
    );
    res.setHeader('ETag', etagFor(a.version));
    return a;
  }

  @Put('projects/:projectId/design-system')
  @RequireAction('design.write')
  async adopt(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const expected = versionOrZero(req.header('if-match'));
    const a = await this.systems.adopt(
      this.ctx(req),
      projectId,
      expected,
      parse(ProjectDesignSystemUpdate, raw),
    );
    res.setHeader('ETag', etagFor(a.version));
    return a;
  }

  @Post('design-briefs/:briefId/implementation-reviews')
  @HttpCode(201)
  @RequireAction('design.write')
  async createImplReview(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('briefId') id: string,
    @Body() raw: unknown,
  ) {
    const r = await this.impl.create(
      this.ctx(req),
      uuidParam('briefId', id),
      parse(DesignImplReviewCreate, raw),
      req.header('idempotency-key'),
      req.path,
    );
    return send(res, r);
  }

  @Get('design-implementation-reviews/:reviewId')
  @RequireAction('project.read')
  async getImplReview(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('reviewId') id: string,
  ) {
    const r = await this.impl.get(this.ctx(req).scope, uuidParam('reviewId', id));
    res.setHeader('ETag', etagFor(r.version));
    return r;
  }

  @Post('design-implementation-reviews/:reviewId/decision')
  @HttpCode(200)
  @RequireAction('design.review')
  async decide(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('reviewId') id: string,
    @Body() raw: unknown,
  ) {
    const reviewId = uuidParam('reviewId', id);
    const expected = expectedVersion(req.header('if-match'));
    const r = await this.impl.decide(
      this.ctx(req),
      reviewId,
      expected,
      parse(DesignImplReviewDecision, raw),
    );
    res.setHeader('ETag', etagFor(r.version));
    return r;
  }
}
