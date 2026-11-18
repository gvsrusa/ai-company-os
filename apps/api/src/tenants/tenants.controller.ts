import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import { TenantCreate, type Tenant } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  enterTenant,
  isUniqueViolation,
  withTenantTx,
  withUserTx,
  type DB as Schema,
} from '@aicos/database';
import { DB, TENANT_CREATE_LIMITER } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse } from '../common/validation.js';
import { runIdempotent } from '../common/idempotency.js';
import { send } from '../common/http.js';
import { recordChange } from '../audit/record.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';
import type { RateLimiter } from '../common/rate-limiter.js';

@Controller('v1/tenants')
export class TenantsController {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TENANT_CREATE_LIMITER) private readonly limiter: RateLimiter,
  ) {}

  /** Self-serve tenant creation; the caller becomes its owner atomically (M1-12). */
  @Post()
  @HttpCode(201)
  @NoTenant()
  async create(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Body() raw: unknown,
  ) {
    const actor = requireActor(req);
    const input = parse(TenantCreate, raw);
    const result = await runIdempotent(
      this.db,
      (fn) => withUserTx(this.db, actor.userId, fn),
      {
        userId: actor.userId,
        key: req.header('idempotency-key'),
        method: 'POST',
        path: req.path,
        tenantId: null,
        body: input,
      },
      async (trx) => {
        // Charged only for real creations, so a replayed retry is never rate limited.
        this.limiter.consume(actor.userId);
        let id: string;
        try {
          const r = await sql<{
            id: string;
          }>`SELECT auth.create_tenant(${input.slug}, ${input.name}) AS id`.execute(trx);
          const created = r.rows[0]?.id;
          if (!created) throw new Error('tenant creation returned no id');
          id = created;
        } catch (e) {
          if (isUniqueViolation(e))
            throw new DomainError('conflict', 'This tenant slug is already in use.');
          throw e;
        }
        await enterTenant(trx, id);
        const t = await trx
          .selectFrom('tenants')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        await recordChange(trx, {
          tenantId: id,
          actorId: actor.userId,
          correlationId: req.correlationId,
          action: 'tenant.created',
          resourceType: 'tenant',
          resourceId: id,
          metadata: { slug: t.slug, name: t.name },
          event: { type: 'TenantCreated', version: 1, payload: { tenantId: id, slug: t.slug } },
        });
        return { status: 201, body: toTenant(t, 'owner') };
      },
    );
    return send(res, result);
  }

  @Get(':tenantId')
  @RequireAction('tenant.read')
  async get(@Req() req: AppRequest, @Param('tenantId') _id: string): Promise<Tenant> {
    const actor = requireActor(req);
    const { tenantId, role } = requireTenant(req);
    const t = await withTenantTx(this.db, { userId: actor.userId, tenantId }, (trx) =>
      trx.selectFrom('tenants').selectAll().where('id', '=', tenantId).executeTakeFirst(),
    );
    if (!t) throw new DomainError('not_found', 'The requested resource was not found.');
    return toTenant(t, role);
  }
}

function toTenant(
  t: { id: string; slug: string; name: string; created_at: Date },
  role: Tenant['role'],
): Tenant {
  return { id: t.id, slug: t.slug, name: t.name, role, createdAt: t.created_at.toISOString() };
}
