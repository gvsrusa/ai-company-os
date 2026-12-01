import { Body, Controller, Delete, Get, Inject, Param, Put, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { TenantSecretName, TenantSecretPut } from '@aicos/contracts';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor, expectedVersion } from '../common/http.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { SecretsService, type Ctx } from './secrets.service.js';

/**
 * Company secrets (INT-001, ADR-0047): write-only. Values go in through PUT and are only ever
 * decrypted just in time where a `vault:` reference is used; no route returns one.
 */
@Controller('v1')
export class SecretsController {
  constructor(@Inject(SecretsService) private readonly svc: SecretsService) {}

  private ctx(req: AppRequest): Ctx {
    return {
      scope: { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId },
      correlationId: req.correlationId,
    };
  }

  @Get('companies/:companyId/secrets')
  @RequireAction('integration.manage')
  list(@Req() req: AppRequest, @Param('companyId') id: string) {
    return this.svc.list(this.ctx(req), uuidParam('companyId', id));
  }

  @Put('companies/:companyId/secrets/:name')
  @RequireAction('integration.manage')
  async put(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Param('name') name: string,
    @Body() raw: unknown,
  ) {
    const companyId = uuidParam('companyId', id);
    const secretName = parse(TenantSecretName, name);
    const ifMatch = req.header('if-match');
    const expected = ifMatch === undefined ? null : expectedVersion(ifMatch);
    const { value } = parse(TenantSecretPut, raw);
    const r = await this.svc.put(this.ctx(req), companyId, secretName, value, expected);
    res.status(r.created ? 201 : 200);
    res.setHeader('ETag', etagFor(r.secret.version));
    return r.secret;
  }

  @Delete('companies/:companyId/secrets/:name')
  @RequireAction('integration.manage')
  async revoke(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('companyId') id: string,
    @Param('name') name: string,
  ) {
    const s = await this.svc.revoke(
      this.ctx(req),
      uuidParam('companyId', id),
      parse(TenantSecretName, name),
      expectedVersion(req.header('if-match')),
    );
    res.setHeader('ETag', etagFor(s.version));
    return s;
  }
}
