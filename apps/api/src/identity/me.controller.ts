import { Controller, Get, Inject, Req } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { Me } from '@aicos/contracts';
import { currentProfile, myMemberships, withUserTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, type AppRequest } from '../common/request-context.js';
import { NoTenant } from '../tenancy/tenant.guard.js';

@Controller('v1/me')
export class MeController {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /** Caller identity and memberships. Never returns provider tokens (SAD §8.1). */
  @Get()
  @NoTenant()
  async me(@Req() req: AppRequest): Promise<Me> {
    const actor = requireActor(req);
    return withUserTx(this.db, actor.userId, async (trx) => {
      const profile = await currentProfile(trx);
      const memberships = await myMemberships(trx);
      return {
        id: actor.userId,
        displayName: profile?.display_name ?? actor.subject,
        memberships: memberships.map((m) => ({
          tenantId: m.tenant_id,
          tenantSlug: m.tenant_slug,
          tenantName: m.tenant_name,
          role: m.role,
          state: m.state,
        })),
      };
    });
  }
}
