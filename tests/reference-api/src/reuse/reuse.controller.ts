import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import {
  AccessGrantDecision,
  AccessGrantRequest,
  CapabilityAction,
  CapabilityQuestionAssign,
  CapabilityRequestCreate,
  ChangeProposalCreate,
  ChangeProposalDecision,
  ChangeSimulationRequest,
  ConsumerVerification,
  Escalation,
  ProviderDelivery,
  ServiceCredentialCreate,
  ServiceTokenRequest,
} from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor, expectedVersion, send } from '../common/http.js';
import { runIdempotent } from '../common/idempotency.js';
import type { Kysely, Transaction } from 'kysely';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { Public } from '../identity/auth.guard.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';
import { GrantsService } from './grants.service.js';
import { ImpactService } from './impact.service.js';
import { CapabilityService } from './capability.service.js';

/** Cross-team reuse (M5): access grants, change impact, capability requests. */
@Controller('v1')
export class ReuseController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(GrantsService) private readonly grants: GrantsService,
    @Inject(ImpactService) private readonly impact: ImpactService,
    @Inject(CapabilityService) private readonly cap: CapabilityService,
  ) {}

  private ctx(req: AppRequest) {
    const t = requireTenant(req);
    return {
      scope: { userId: requireActor(req).userId, tenantId: t.tenantId },
      correlationId: req.correlationId,
      role: t.role,
    };
  }
  /** Create routes honour Idempotency-Key: the record and the effect commit in one transaction. */
  private async idempotent(
    req: AppRequest,
    res: Response,
    body: unknown,
    exec: (trx: Transaction<Schema>) => Promise<Record<string, unknown>>,
  ) {
    const scope = this.ctx(req).scope;
    const r = await runIdempotent(
      this.db,
      (fn) => withTenantTx(this.db, scope, fn),
      {
        userId: scope.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: scope.tenantId,
        body,
      },
      async (trx) => ({ status: 201, body: await exec(trx) }),
    );
    return send(res, r);
  }

  private tag<T extends { version: number }>(res: Response, body: T): T {
    res.setHeader('ETag', etagFor(body.version));
    res.setHeader('Cache-Control', 'no-store');
    return body;
  }

  // ------------------------------------------------------------ access grants
  @Post('access-grants')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async requestGrant(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() raw: unknown,
  ) {
    const input = parse(AccessGrantRequest, raw);
    return this.idempotent(req, res, input, (trx) =>
      this.grants.request(this.ctx(req), input, trx),
    );
  }

  @Get('applications/:applicationId/access-grants')
  @RequireAction('catalog.read')
  listGrants(@Req() req: AppRequest, @Param('applicationId') id: string) {
    return this.grants.list(this.ctx(req).scope, uuidParam('applicationId', id));
  }

  @Post('access-grants/:grantId/decision')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async decideGrant(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('grantId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.grants.decide(
        this.ctx(req),
        uuidParam('grantId', id),
        expectedVersion(req.header('if-match')),
        parse(AccessGrantDecision, raw),
      ),
    );
  }

  @Post('access-grants/:grantId/revoke')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async revokeGrant(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('grantId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.grants.revoke(
        this.ctx(req),
        uuidParam('grantId', id),
        parse(Escalation, raw).reason,
      ),
    );
  }

  @Post('applications/:applicationId/service-credentials')
  @HttpCode(201)
  @RequireAction('reuse.decide')
  async issueCredential(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('applicationId') id: string,
    @Body() raw: unknown,
  ) {
    res.setHeader('Cache-Control', 'no-store');
    return this.grants.issueCredential(
      this.ctx(req),
      uuidParam('applicationId', id),
      parse(ServiceCredentialCreate, raw).environment,
    );
  }

  @Get('applications/:applicationId/service-credentials')
  @RequireAction('catalog.read')
  listCredentials(@Req() req: AppRequest, @Param('applicationId') id: string) {
    return this.grants.listCredentials(this.ctx(req).scope, uuidParam('applicationId', id));
  }

  @Post('service-credentials/:credentialId/revoke')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  revokeCredential(@Req() req: AppRequest, @Param('credentialId') id: string) {
    return this.grants.revokeCredential(this.ctx(req), uuidParam('credentialId', id));
  }

  /** Client-credentials exchange for deployed applications (JSON body). Authenticated by the credential. */
  @Public()
  @NoTenant()
  @Post('service-tokens')
  @HttpCode(200)
  async serviceToken(@Res({ passthrough: true }) res: Response, @Body() raw: unknown) {
    const b = parse(ServiceTokenRequest, raw);
    res.setHeader('Cache-Control', 'no-store');
    return this.grants.token(b.client_id, b.client_secret, b.audience, b.scope);
  }

  // ------------------------------------------------------------ change impact
  @Post('interfaces/:interfaceId/change-proposals')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async propose(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('interfaceId') id: string,
    @Body() raw: unknown,
  ) {
    const interfaceId = uuidParam('interfaceId', id);
    const input = parse(ChangeProposalCreate, raw);
    // Validate the candidate before the idempotent transaction opens (no connection held).
    await this.impact.precheck(this.ctx(req).scope, interfaceId, input.contract);
    return this.idempotent(req, res, input, (trx) =>
      this.impact.propose(this.ctx(req), interfaceId, input, trx),
    );
  }

  /** Read-only impact report of a candidate contract; records nothing (LIF-011). */
  @Post('interfaces/:interfaceId/change-simulations')
  @HttpCode(200)
  @RequireAction('catalog.read')
  simulate(@Req() req: AppRequest, @Param('interfaceId') id: string, @Body() raw: unknown) {
    const interfaceId = uuidParam('interfaceId', id);
    return this.impact.simulate(
      this.ctx(req).scope,
      interfaceId,
      parse(ChangeSimulationRequest, raw),
    );
  }

  @Get('interfaces/:interfaceId/change-proposals')
  @RequireAction('catalog.read')
  listProposals(@Req() req: AppRequest, @Param('interfaceId') id: string) {
    return this.impact.list(this.ctx(req).scope, uuidParam('interfaceId', id));
  }

  @Get('change-proposals/:proposalId')
  @RequireAction('catalog.read')
  async getProposal(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('proposalId') id: string,
  ) {
    return this.tag(res, await this.impact.get(this.ctx(req).scope, uuidParam('proposalId', id)));
  }

  @Post('change-proposals/:proposalId/decision')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async decideProposal(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('proposalId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.impact.decide(
        this.ctx(req),
        uuidParam('proposalId', id),
        expectedVersion(req.header('if-match')),
        parse(ChangeProposalDecision, raw),
      ),
    );
  }

  // ------------------------------------------------------------ capability requests
  @Post('companies/:companyId/capability-requests')
  @HttpCode(201)
  @RequireAction('catalog.write')
  async createCapability(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const input = parse(CapabilityRequestCreate, raw);
    return this.idempotent(req, res, input, (trx) =>
      this.cap.create(this.ctx(req), companyId, input, trx),
    );
  }

  @Get('companies/:companyId/capability-requests')
  @RequireAction('catalog.read')
  listCapabilities(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.cap.list(this.ctx(req).scope, uuidParam('companyId', id));
  }

  @Get('capability-requests/:requestId')
  @RequireAction('catalog.read')
  async getCapability(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
  ) {
    return this.tag(res, await this.cap.get(this.ctx(req).scope, uuidParam('requestId', id)));
  }

  /** Workflow actions; provider-side ones are restricted to owner/admin who is not the requester (in the service). */
  @Post('capability-requests/:requestId/actions')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async actCapability(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.cap.act(
        this.ctx(req),
        uuidParam('requestId', id),
        expectedVersion(req.header('if-match')),
        parse(CapabilityAction, raw),
      ),
    );
  }

  /** ADR-0125: the open provider question, who answers it, and what the caller may do. */
  @Get('capability-requests/:requestId/question')
  @RequireAction('catalog.read')
  async capabilityQuestion(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
  ) {
    const q = await this.cap.question(this.ctx(req), uuidParam('requestId', id));
    res.setHeader('ETag', etagFor(q.requestVersion));
    res.setHeader('Cache-Control', 'no-store');
    return q;
  }

  /** ADR-0125: hand the open question to a teammate; If-Match is the request version. */
  @Post('capability-requests/:requestId/question/assignment')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async assignCapabilityQuestion(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    const q = await this.cap.assignQuestion(
      this.ctx(req),
      uuidParam('requestId', id),
      expectedVersion(req.header('if-match')),
      parse(CapabilityQuestionAssign, raw),
    );
    res.setHeader('ETag', etagFor(q.requestVersion));
    res.setHeader('Cache-Control', 'no-store');
    return q;
  }

  @Post('capability-requests/:requestId/delivery')
  @HttpCode(200)
  @RequireAction('reuse.decide')
  async deliver(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.cap.deliver(
        this.ctx(req),
        uuidParam('requestId', id),
        expectedVersion(req.header('if-match')),
        parse(ProviderDelivery, raw),
      ),
    );
  }

  @Post('capability-requests/:requestId/verification')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async verify(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.cap.verify(
        this.ctx(req),
        uuidParam('requestId', id),
        expectedVersion(req.header('if-match')),
        parse(ConsumerVerification, raw),
      ),
    );
  }

  @Post('capability-requests/:requestId/escalation')
  @HttpCode(200)
  @RequireAction('catalog.write')
  async escalate(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('requestId') id: string,
    @Body() raw: unknown,
  ) {
    return this.tag(
      res,
      await this.cap.escalate(
        this.ctx(req),
        uuidParam('requestId', id),
        parse(Escalation, raw).reason,
      ),
    );
  }
}

/** Public verification keys for service tokens. */
@Controller('.well-known')
export class ServiceJwksController {
  constructor(@Inject(GrantsService) private readonly grants: GrantsService) {}

  @Public()
  @NoTenant()
  @Get('aicos-service-jwks.json')
  jwks() {
    return this.grants.jwks();
  }
}
