import { createHash, randomBytes } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Req } from '@nestjs/common';
import { sql, type Kysely, type Selectable } from 'kysely';
import {
  InvitationCreate,
  InvitationRedeem,
  type Invitation as InvitationSchema,
} from '@aicos/contracts';
import type { z } from 'zod';

type Invitation = z.infer<typeof InvitationSchema>;
import { DomainError } from '@aicos/domain';
import {
  withTenantTx,
  withUserTx,
  type DB as Schema,
  type InvitationsTable,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { recordChange } from '../audit/record.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';

const hash = (code: string) => `sha256:${createHash('sha256').update(code).digest('hex')}`;

function toInvitation(r: Selectable<InvitationsTable>): Invitation {
  const status = r.redeemed_at
    ? 'redeemed'
    : r.revoked_at
      ? 'revoked'
      : r.expires_at.getTime() <= Date.now()
        ? 'expired'
        : 'open';
  return {
    id: r.id,
    role: r.role,
    note: r.note,
    expiresAt: r.expires_at.toISOString(),
    createdAt: r.created_at.toISOString(),
    status,
  };
}

// ponytail: in-process limiter, correct for a single API instance (see threat model).
const redeemLimiter = new RateLimiter(10, 60_000);

/** Organization invitations (ORG-001): owners/admins invite; the invited person redeems after signing in. */
@Controller('v1')
export class InvitationsController {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  @Post('tenants/:tenantId/invitations')
  @HttpCode(201)
  @RequireAction('member.invite')
  async create(@Req() req: AppRequest, @Param('tenantId') _id: string, @Body() raw: unknown) {
    const actor = requireActor(req);
    const { tenantId } = requireTenant(req);
    const input = parse(InvitationCreate, raw);
    const code = randomBytes(24).toString('base64url');
    const row = await withTenantTx(this.db, { userId: actor.userId, tenantId }, async (trx) => {
      const r = await trx
        .insertInto('invitations')
        .values({
          tenant_id: tenantId,
          role: input.role,
          code_sha256: hash(code),
          note: input.note,
          expires_at: new Date(Date.now() + input.expiresInHours * 3_600_000),
          created_by: actor.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId,
        actorId: actor.userId,
        correlationId: req.correlationId,
        action: 'invitation.created',
        resourceType: 'invitation',
        resourceId: r.id,
        metadata: { role: r.role, expiresAt: r.expires_at.toISOString() },
        event: {
          type: 'InvitationCreated',
          version: 1,
          payload: { invitationId: r.id, role: r.role },
        },
      });
      return r;
    });
    return { ...toInvitation(row), code };
  }

  @Get('tenants/:tenantId/invitations')
  @RequireAction('member.invite')
  async list(@Req() req: AppRequest, @Param('tenantId') _id: string) {
    const actor = requireActor(req);
    const { tenantId } = requireTenant(req);
    const rows = await withTenantTx(this.db, { userId: actor.userId, tenantId }, (trx) =>
      trx.selectFrom('invitations').selectAll().orderBy('created_at', 'desc').limit(100).execute(),
    );
    return { items: rows.map(toInvitation) };
  }

  @Post('tenants/:tenantId/invitations/:invitationId/revoke')
  @HttpCode(200)
  @RequireAction('member.invite')
  async revoke(
    @Req() req: AppRequest,
    @Param('tenantId') _t: string,
    @Param('invitationId') id: string,
  ) {
    const actor = requireActor(req);
    const { tenantId } = requireTenant(req);
    const invitationId = uuidParam('invitationId', id);
    return withTenantTx(this.db, { userId: actor.userId, tenantId }, async (trx) => {
      const r = await trx
        .updateTable('invitations')
        .set({ revoked_at: new Date() })
        .where('id', '=', invitationId)
        .where('redeemed_at', 'is', null)
        .where('revoked_at', 'is', null)
        .returningAll()
        .executeTakeFirst();
      if (!r) throw new DomainError('not_found', 'No open invitation with that id.');
      await recordChange(trx, {
        tenantId,
        actorId: actor.userId,
        correlationId: req.correlationId,
        action: 'invitation.revoked',
        resourceType: 'invitation',
        resourceId: r.id,
        metadata: {},
        event: { type: 'InvitationRevoked', version: 1, payload: { invitationId: r.id } },
      });
      return toInvitation(r);
    });
  }

  /** Redeems a code for the signed-in person. Unknown, expired, revoked and used codes look the same. */
  @Post('invitations/redeem')
  @HttpCode(200)
  @NoTenant()
  async redeem(@Req() req: AppRequest, @Body() raw: unknown) {
    const actor = requireActor(req);
    redeemLimiter.consume(actor.userId);
    const { code } = parse(InvitationRedeem, raw);
    const tenantId = await withUserTx(this.db, actor.userId, async (trx) => {
      const r = await sql<{
        tenant_id: string | null;
      }>`SELECT auth.redeem_invitation(${hash(code)}) AS tenant_id`.execute(trx);
      return r.rows[0]?.tenant_id ?? null;
    });
    if (!tenantId)
      throw new DomainError(
        'not_found',
        'This invitation is invalid, expired, revoked or already used.',
      );
    return { tenantId };
  }
}
