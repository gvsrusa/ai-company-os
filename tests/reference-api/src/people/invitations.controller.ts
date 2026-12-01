import { createHash, randomBytes } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Param, Post, Query, Req } from '@nestjs/common';
import { sql, type Kysely, type Selectable } from 'kysely';
import {
  InvitationCreate,
  InvitationListQuery,
  InvitationRedeem,
  type Invitation as InvitationSchema,
} from '@aicos/contracts';
import type { z } from 'zod';

type Invitation = z.infer<typeof InvitationSchema>;
import { DomainError } from '@aicos/domain';
import {
  enterTenant,
  withTenantTx,
  withUserTx,
  type DB as Schema,
  type InvitationsTable,
} from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { recordChange } from '../audit/record.js';
import { RateLimiter } from '../common/rate-limiter.js';
import { NoTenant, RequireAction } from '../tenancy/tenant.guard.js';

const hash = (code: string) => `sha256:${createHash('sha256').update(code).digest('hex')}`;

function toInvitation(
  r: Pick<
    Selectable<InvitationsTable>,
    'id' | 'role' | 'note' | 'expires_at' | 'created_at' | 'redeemed_at' | 'revoked_at'
  >,
): Invitation {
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
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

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

  /**
   * Newest first by (created_at, id), keyset-paged. ADR-0150: `status=open` filters open,
   * unexpired invitations in SQL before the limit, so an open one behind any number of consumed
   * ones is still found. Neither the code nor its digest is selected.
   */
  @Get('tenants/:tenantId/invitations')
  @RequireAction('member.invite')
  async list(@Req() req: AppRequest, @Param('tenantId') _id: string, @Query() raw: unknown) {
    const actor = requireActor(req);
    const { tenantId } = requireTenant(req);
    const q = parse(InvitationListQuery, raw);
    const listScope = `invitations:${tenantId}:${q.status ?? 'all'}`;
    const after = q.cursor ? this.cursors.decode(listScope, q.cursor) : undefined;
    const rows = await withTenantTx(this.db, { userId: actor.userId, tenantId }, (trx) => {
      let s = trx
        .selectFrom('invitations')
        .select([
          'id',
          'role',
          'note',
          'expires_at',
          'created_at',
          'redeemed_at',
          'revoked_at',
          sql<string>`created_at::text`.as('cursor_ts'),
        ])
        .where('tenant_id', '=', tenantId);
      if (q.status === 'open')
        s = s
          .where('redeemed_at', 'is', null)
          .where('revoked_at', 'is', null)
          .where(sql<boolean>`expires_at > now()`);
      if (after)
        s = s.where(sql<boolean>`(created_at, id) < (${after.ts}::timestamptz, ${after.id}::uuid)`);
      return s
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.limit + 1)
        .execute();
    });
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map(toInvitation),
      nextCursor:
        rows.length > q.limit && last
          ? this.cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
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
      // ADR-0150: eligibility is rechecked here, under the row lock the UPDATE takes. A redemption
      // holding the lock first commits redeemed_at, and this UPDATE then matches nothing.
      const r = await trx
        .updateTable('invitations')
        .set({ revoked_at: new Date() })
        .where('id', '=', invitationId)
        .where('redeemed_at', 'is', null)
        .where('revoked_at', 'is', null)
        .where(sql<boolean>`expires_at > now()`)
        .returningAll()
        .executeTakeFirst();
      if (!r) {
        const now = await trx
          .selectFrom('invitations')
          .selectAll()
          .where('id', '=', invitationId)
          .executeTakeFirst();
        if (!now) throw new DomainError('not_found', 'No invitation with that id.');
        const status = toInvitation(now).status;
        throw new DomainError(
          'invitation_not_open',
          status === 'redeemed'
            ? 'This invitation was already used to join; it cannot be revoked.'
            : status === 'revoked'
              ? 'This invitation was already revoked.'
              : 'This invitation already expired; its link no longer works.',
        );
      }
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

  /**
   * Redeems a code for the signed-in person. Unknown, expired, revoked and used codes, and
   * (ADR-0154) a suspended member's attempt, look the same.
   */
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
      const joined = r.rows[0]?.tenant_id ?? null;
      if (!joined) return null;
      // ADR-0150: the redemption is audited in its own transaction, so a revocation racing it
      // and the membership it creates always agree with the audit trail. ADR-0154: a person
      // whose membership here is not active (suspended) is refused inside
      // auth.redeem_invitation, before the code is consumed, with the same answer as an
      // invalid code; nothing is audited and the invitation stays open for an eligible person.
      await enterTenant(trx, joined);
      const inv = await trx
        .selectFrom('invitations')
        .select(['id', 'role'])
        .where('code_sha256', '=', hash(code))
        .executeTakeFirst();
      if (inv)
        await recordChange(trx, {
          tenantId: joined,
          actorId: actor.userId,
          correlationId: req.correlationId,
          action: 'invitation.redeemed',
          resourceType: 'invitation',
          resourceId: inv.id,
          metadata: { role: inv.role },
          event: {
            type: 'InvitationRedeemed',
            version: 1,
            payload: { invitationId: inv.id, role: inv.role },
          },
        });
      return joined;
    });
    if (!tenantId)
      throw new DomainError(
        'not_found',
        'This invitation is invalid, expired, revoked or already used.',
      );
    return { tenantId };
  }
}
