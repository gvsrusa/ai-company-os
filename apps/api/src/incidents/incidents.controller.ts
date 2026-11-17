import {
  Body,
  Controller,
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
import type { Kysely } from 'kysely';
import {
  ChangeRecordCreate,
  ChangeRecordRollback,
  ChangeRecordVerify,
  OnCallUpdate,
  OperationsSettingsUpdate,
  PolicyAttestationCreate,
  SignalClose,
  SignalCreate,
  SignalQuery,
  SignalSourceCreate,
  SignalTriage,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB, SIGNAL_WEBHOOK_LIMITER } from '../tokens.js';
import type { RateLimiter } from '../common/rate-limiter.js';
import { runIdempotent } from '../common/idempotency.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { Public } from '../identity/auth.guard.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';
import type { ActorCtx } from '../common/actor-tx.js';
import { SignalsService } from './signals.service.js';
import { ChangeRecordsService } from './change-records.service.js';

const ctxOf = (req: AppRequest): ActorCtx => ({
  scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
  correlationId: req.correlationId,
});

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

/**
 * Signals, remediation change records, service ownership and policy attestations (OPS-004,
 * OPS-005, OPS-006; ADR-0041). Every route requires X-Tenant-Id and runs under tenant RLS.
 */
@Controller('v1')
export class IncidentsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(SignalsService) private readonly signals: SignalsService,
    @Inject(ChangeRecordsService) private readonly changes: ChangeRecordsService,
  ) {}

  private idem<T extends Record<string, unknown>>(
    req: AppRequest,
    ctx: ActorCtx,
    body: unknown,
    fn: (
      trx: Parameters<Parameters<typeof withTenantTx>[2]>[0],
    ) => Promise<{ status: number; body: T }>,
  ) {
    return runIdempotent(
      this.db,
      (f) => withTenantTx(this.db, ctx.scope, f),
      {
        userId: ctx.scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: ctx.scope.tenantId,
        body,
      },
      fn,
    );
  }

  // ------------------------------------------------------------------ signals
  @Post('companies/:companyId/signals')
  @HttpCode(201)
  @RequireAction('signal.write')
  async report(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = ctxOf(req);
    const input = parse(SignalCreate, raw);
    const r = await this.idem(req, ctx, input, async (trx) => {
      const out = await this.signals.intake(trx, ctx, companyId, input, 'api');
      return { status: out.status === 'recorded' ? 201 : 200, body: out };
    });
    return send(res, r);
  }

  @Get('companies/:companyId/signals')
  @RequireAction('project.read')
  list(@Req() req: AppRequest, @Param('companyId') id: string, @Query() raw: unknown) {
    return this.signals.list(
      ctxOf(req).scope,
      uuidParam('companyId', id),
      parse(SignalQuery, raw ?? {}),
    );
  }

  @Get('signals/:signalId')
  @RequireAction('project.read')
  async get(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('signalId') id: string,
  ) {
    const d = await this.signals.get(ctxOf(req).scope, uuidParam('signalId', id));
    res.setHeader('ETag', etagFor(d.signal.version));
    return d;
  }

  @Patch('signals/:signalId')
  @RequireAction('signal.write')
  async triage(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('signalId') id: string,
    @Body() raw: unknown,
  ) {
    const s = await this.signals.triage(
      ctxOf(req),
      uuidParam('signalId', id),
      expectedVersion(req.header('if-match')),
      parse(SignalTriage, raw),
    );
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }

  @Post('signals/:signalId/close')
  @HttpCode(200)
  @RequireAction('signal.write')
  async close(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('signalId') id: string,
    @Body() raw: unknown,
  ) {
    const s = await this.signals.close(
      ctxOf(req),
      uuidParam('signalId', id),
      expectedVersion(req.header('if-match')),
      parse(SignalClose, raw),
    );
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }

  // ------------------------------------------------------------------ sources
  @Post('companies/:companyId/signal-sources')
  @HttpCode(201)
  @RequireAction('integration.manage')
  async createSource(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = ctxOf(req);
    const input = parse(SignalSourceCreate, raw);
    const r = await this.idem(req, ctx, input, async (trx) => ({
      status: 201,
      body: await this.signals.createSource(trx, ctx, companyId, input),
    }));
    return send(res, r);
  }

  @Get('companies/:companyId/signal-sources')
  @RequireAction('catalog.read')
  listSources(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.signals.listSources(ctxOf(req).scope, uuidParam('companyId', id));
  }

  @Post('signal-sources/:sourceId/disable')
  @HttpCode(200)
  @RequireAction('integration.manage')
  async disableSource(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('sourceId') id: string,
  ) {
    const s = await this.signals.disableSource(
      ctxOf(req),
      uuidParam('sourceId', id),
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }

  @Post('repositories/:repositoryId/sync-security-alerts')
  @HttpCode(200)
  @RequireAction('integration.manage')
  syncSecurityAlerts(@Req() req: AppRequest, @Param('repositoryId') id: string) {
    return this.signals.syncSecurityAlerts(ctxOf(req), uuidParam('repositoryId', id));
  }

  // ------------------------------------------------------------------ settings
  @Get('companies/:companyId/operations-settings')
  @RequireAction('company.read')
  async settings(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
  ) {
    const s = await this.signals.settings(ctxOf(req).scope, uuidParam('companyId', id));
    res.setHeader('ETag', `"${s.version}"`);
    return s;
  }

  @Put('companies/:companyId/operations-settings')
  @RequireAction('policy.manage')
  async putSettings(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const s = await this.signals.putSettings(
      ctxOf(req),
      uuidParam('companyId', id),
      versionOrZero(req.header('if-match')),
      parse(OperationsSettingsUpdate, raw),
    );
    res.setHeader('ETag', `"${s.version}"`);
    return s;
  }

  // ------------------------------------------------------------------ ownership
  @Get('companies/:companyId/service-ownership')
  @RequireAction('catalog.read')
  async ownership(@Req() req: AppRequest, @Param('companyId') id: string) {
    return { items: await this.signals.ownership(ctxOf(req).scope, uuidParam('companyId', id)) };
  }

  @Put('applications/:applicationId/on-call')
  @RequireAction('catalog.write')
  async onCall(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    const o = await this.signals.setOnCall(
      ctxOf(req),
      uuidParam('applicationId', id),
      expectedVersion(req.header('if-match')),
      parse(OnCallUpdate, raw),
    );
    res.setHeader('ETag', etagFor(o.version));
    return o;
  }

  // ------------------------------------------------------------------ attestations
  @Post('companies/:companyId/policy-attestations')
  @HttpCode(201)
  @RequireAction('policy.manage')
  async attest(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const ctx = ctxOf(req);
    const input = parse(PolicyAttestationCreate, raw);
    const r = await this.idem(req, ctx, input, async (trx) => ({
      status: 201,
      body: await this.signals.attest(trx, ctx, companyId, input),
    }));
    return send(res, r);
  }

  @Get('companies/:companyId/policy-attestations')
  @RequireAction('company.read')
  attestations(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.signals.attestations(ctxOf(req).scope, uuidParam('companyId', id));
  }

  // ------------------------------------------------------------------ change records
  @Post('tasks/:taskId/change-records')
  @HttpCode(201)
  @RequireAction('signal.write')
  async createChange(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('taskId') id: string,
    @Body() raw: unknown,
  ) {
    const taskId = uuidParam('taskId', id);
    const ctx = ctxOf(req);
    const input = parse(ChangeRecordCreate, raw);
    const r = await this.idem(req, ctx, input, async (trx) => ({
      status: 201,
      body: await this.changes.create(trx, ctx, taskId, input),
    }));
    return send(res, r);
  }

  @Get('tasks/:taskId/change-records')
  @RequireAction('project.read')
  listChanges(@Req() req: AppRequest, @Param('taskId') id: string) {
    return this.changes.listForTask(ctxOf(req).scope, uuidParam('taskId', id));
  }

  @Get('change-records/:changeRecordId')
  @RequireAction('project.read')
  async getChange(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('changeRecordId') id: string,
  ) {
    const c = await this.changes.get(ctxOf(req).scope, uuidParam('changeRecordId', id));
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Post('change-records/:changeRecordId/approve')
  @HttpCode(200)
  @RequireAction('approval.decide')
  async approveChange(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('changeRecordId') id: string,
  ) {
    const c = await this.changes.approve(
      ctxOf(req),
      uuidParam('changeRecordId', id),
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Post('change-records/:changeRecordId/implement')
  @HttpCode(200)
  @RequireAction('signal.write')
  async implementChange(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('changeRecordId') id: string,
  ) {
    const c = await this.changes.implement(
      ctxOf(req),
      uuidParam('changeRecordId', id),
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Post('change-records/:changeRecordId/verify')
  @HttpCode(200)
  @RequireAction('signal.write')
  async verifyChange(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('changeRecordId') id: string,
    @Body() raw: unknown,
  ) {
    const c = await this.changes.verify(
      ctxOf(req),
      uuidParam('changeRecordId', id),
      expectedVersion(req.header('if-match')),
      parse(ChangeRecordVerify, raw),
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }

  @Post('change-records/:changeRecordId/rollback')
  @HttpCode(200)
  @RequireAction('signal.write')
  async rollbackChange(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('changeRecordId') id: string,
    @Body() raw: unknown,
  ) {
    const c = await this.changes.rollback(
      ctxOf(req),
      uuidParam('changeRecordId', id),
      expectedVersion(req.header('if-match')),
      parse(ChangeRecordRollback, raw),
    );
    res.setHeader('ETag', etagFor(c.version));
    return c;
  }
}

/** Signed signal webhook intake: public, authenticated by HMAC + timestamp only (OPS-004). */
@Controller('webhooks')
export class SignalWebhookController {
  constructor(
    @Inject(SignalsService) private readonly signals: SignalsService,
    @Inject(SIGNAL_WEBHOOK_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  @Public()
  @NoTenant()
  @Post('signals/:sourceId')
  @HttpCode(202)
  async receive(@Req() req: AppRequest, @Param('sourceId') id: string) {
    // Per client IP, before any lookup: unknown sources and bad signatures count too (429).
    this.limiter.consume(`signal-webhook-ip:${req.ip ?? 'unknown'}`);
    const body = req.body as unknown;
    const raw = Buffer.isBuffer(body) ? body : null;
    const sourceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      ? id
      : null;
    const out =
      raw && sourceId
        ? await this.signals.receiveWebhook(
            sourceId,
            raw,
            {
              signature: req.header('x-aicos-signature'),
              timestamp: req.header('x-aicos-timestamp'),
            },
            req.correlationId,
          )
        : 'rejected';
    // One uniform answer for an unknown or disabled source, a bad signature or a stale timestamp.
    if (out === 'rejected')
      throw new DomainError('unauthenticated', 'Webhook signature verification failed.');
    return { status: out.status, signalId: out.signal.id, taskId: out.signal.taskId };
  }
}
