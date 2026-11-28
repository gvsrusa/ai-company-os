import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import {
  ConnectionCreate,
  DesignBriefCreate,
  DesignConceptSubmit,
  DesignReviewCreate,
  PullRequestImpactCheckCreate,
  RepositoryVerify,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, send } from '../common/http.js';
import { Public } from '../identity/auth.guard.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';
import { DesignService } from '../design/design.service.js';
import { EngineeringService, type Ctx } from './engineering.service.js';
import { ImpactCheckService } from './impact-check.service.js';

function ifMatch(header: string | undefined): number {
  if (!header)
    throw new DomainError(
      'precondition_required',
      'If-Match with the current version ETag is required.',
    );
  const m = /^"([1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!m?.[1])
    throw new DomainError('precondition_failed', 'If-Match does not match the current version.');
  return Number(m[1]);
}

/** Integration Hub, design workflow and engineering evidence (M4). */
@Controller('v1')
export class EngineeringController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(EngineeringService) private readonly eng: EngineeringService,
    @Inject(DesignService) private readonly design: DesignService,
    @Inject(ImpactCheckService) private readonly impactChecks: ImpactCheckService,
  ) {}

  private ctx(req: AppRequest): Ctx {
    const tenant = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: tenant.tenantId },
      correlationId: req.correlationId,
      role: tenant.role,
    };
  }

  @Post('companies/:companyId/connections')
  @HttpCode(201)
  @RequireAction('integration.manage')
  async createConnection(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = this.ctx(req);
    const input = parse(ConnectionCreate, raw);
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
        body: await this.eng.createConnection(trx, ctx, companyId, input),
      }),
    );
    return send(res, r);
  }

  @Get('companies/:companyId/connections')
  @RequireAction('catalog.read')
  listConnections(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.eng.listConnections(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Post('connections/:connectionId/verify')
  @HttpCode(200)
  @RequireAction('integration.manage')
  verifyConnection(@Req() req: AppRequest, @Param('connectionId') id: string) {
    return this.eng.verifyConnection(this.ctx(req), uuidParam('connectionId', id));
  }

  @Post('repositories/:repositoryId/verify')
  @HttpCode(200)
  @RequireAction('catalog.write')
  verifyRepository(
    @Req() req: AppRequest,
    @Param('repositoryId') id: string,
    @Body() raw: unknown,
  ) {
    return this.eng.verifyRepository(
      this.ctx(req),
      uuidParam('repositoryId', id),
      parse(RepositoryVerify, raw ?? {}).connectionId,
    );
  }

  /** Writes the pull request, evidence records and stale knowledge marks: a write action. */
  @Post('pull-requests/:pullRequestId/refresh')
  @HttpCode(200)
  @RequireAction('task.write')
  refreshPullRequest(@Req() req: AppRequest, @Param('pullRequestId') id: string) {
    return this.eng.refreshPullRequest(this.ctx(req), uuidParam('pullRequestId', id));
  }

  /**
   * Checks the pull request's contracts at its head against the published baselines and their
   * registered consumers (ADR-0060). 412 when the head is no longer `expectedHeadSha`.
   */
  /** ADR-0071: the pull request as last read, with the head and coverage of its checks. */
  @Get('pull-requests/:pullRequestId')
  @RequireAction('project.read')
  pullRequest(@Req() req: AppRequest, @Param('pullRequestId') id: string) {
    return this.eng.pullRequest(this.ctx(req).scope, uuidParam('pullRequestId', id));
  }

  @Post('pull-requests/:pullRequestId/impact-checks')
  @HttpCode(201)
  @RequireAction('task.write')
  runImpactCheck(@Req() req: AppRequest, @Param('pullRequestId') id: string, @Body() raw: unknown) {
    return this.impactChecks.run(
      this.ctx(req),
      uuidParam('pullRequestId', id),
      parse(PullRequestImpactCheckCreate, raw).expectedHeadSha,
    );
  }

  @Get('pull-requests/:pullRequestId/impact-checks/latest')
  @RequireAction('project.read')
  latestImpactCheck(@Req() req: AppRequest, @Param('pullRequestId') id: string) {
    return this.impactChecks.latest(this.ctx(req).scope, uuidParam('pullRequestId', id));
  }

  @Get('tasks/:taskId/evidence')
  @RequireAction('project.read')
  taskEvidence(@Req() req: AppRequest, @Param('taskId') id: string) {
    return this.eng.taskEvidence(this.ctx(req).scope, uuidParam('taskId', id));
  }

  /** Raw artifact bytes. Only images and plain text are served; HTML prototypes are served as text. */
  @Get('artifacts/:artifactId')
  @RequireAction('project.read')
  async artifact(@Req() req: AppRequest, @Res() res: Response, @Param('artifactId') id: string) {
    const ctx = this.ctx(req);
    const a = await this.eng.artifact(ctx.scope, uuidParam('artifactId', id));
    // Approved data exports hold external data: owners and admins only (same 404 otherwise).
    const exportFile = a.kind === 'data_export';
    if (exportFile && ctx.role !== 'owner' && ctx.role !== 'admin')
      throw new DomainError('not_found', 'The requested resource was not found.');
    res.status(200).set({
      'Content-Type':
        a.content_type === 'image/png'
          ? 'image/png'
          : exportFile
            ? 'text/csv; charset=utf-8'
            : 'text/plain; charset=utf-8',
      'Content-Disposition': exportFile ? `attachment; filename="export-${id}.csv"` : 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=31536000, immutable',
      ETag: `"${a.sha256}"`,
    });
    res.end(a.bytes);
  }

  @Post('projects/:projectId/design-briefs')
  @HttpCode(201)
  @RequireAction('design.write')
  async createBrief(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('projectId') id: string,
    @Body() raw: unknown,
  ) {
    const projectId = uuidParam('projectId', id);
    const ctx = this.ctx(req);
    const input = parse(DesignBriefCreate, raw);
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
        body: await this.design.createBrief(trx, ctx, projectId, input),
      }),
    );
    return send(res, r);
  }

  @Get('projects/:projectId/design-briefs')
  @RequireAction('project.read')
  listBriefs(@Req() req: AppRequest, @Param('projectId') id: string) {
    return this.design.listBriefs(this.ctx(req).scope, uuidParam('projectId', id));
  }

  @Get('design-briefs/:briefId')
  @RequireAction('project.read')
  async getBrief(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('briefId') id: string,
  ) {
    const d = await this.design.getBrief(this.ctx(req).scope, uuidParam('briefId', id));
    res.setHeader('ETag', etagFor(d.brief.version));
    return d;
  }

  @Post('design-briefs/:briefId/concepts')
  @HttpCode(201)
  @RequireAction('design.write')
  submitConcept(@Req() req: AppRequest, @Param('briefId') id: string, @Body() raw: unknown) {
    return this.design.submitConcept(
      this.ctx(req),
      uuidParam('briefId', id),
      parse(DesignConceptSubmit, raw),
    );
  }

  @Post('design-concepts/:conceptId/render')
  @HttpCode(200)
  @RequireAction('design.write')
  renderConcept(@Req() req: AppRequest, @Param('conceptId') id: string) {
    return this.design.renderConcept(this.ctx(req), uuidParam('conceptId', id));
  }

  @Post('design-briefs/:briefId/reviews')
  @HttpCode(201)
  @RequireAction('design.review')
  review(@Req() req: AppRequest, @Param('briefId') id: string, @Body() raw: unknown) {
    return this.design.review(
      this.ctx(req),
      uuidParam('briefId', id),
      ifMatch(req.header('if-match')),
      parse(DesignReviewCreate, raw),
    );
  }
}

/** GitHub webhook intake: public route, authenticated by HMAC signature only (INT-011). */
@Controller('webhooks')
export class WebhookController {
  constructor(@Inject(EngineeringService) private readonly eng: EngineeringService) {}

  @Public()
  @NoTenant()
  @Post('github/:connectionId')
  @HttpCode(202)
  async github(@Req() req: AppRequest, @Param('connectionId') id: string) {
    const body = req.body as unknown;
    const raw = Buffer.isBuffer(body) ? body : null;
    const connectionId = /^[0-9a-f-]{36}$/i.test(id) ? id : null;
    const outcome =
      raw && connectionId
        ? await this.eng.receiveGitHubWebhook(connectionId, raw, {
            signature: req.header('x-hub-signature-256'),
            delivery: req.header('x-github-delivery'),
            event: req.header('x-github-event'),
          })
        : 'rejected';
    // One uniform answer for every invalid delivery (unknown connection, bad signature, bad body).
    if (outcome === 'rejected')
      throw new DomainError('unauthenticated', 'Webhook signature verification failed.');
    return { status: outcome };
  }
}
