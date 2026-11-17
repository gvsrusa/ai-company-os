import { Controller, Get, Inject, Param, Req } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { MemberList } from '@aicos/contracts';
import { withTenantTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { RequireAction } from '../tenancy/tenant.guard.js';

/**
 * Member directory (ORG-001): who belongs to the tenant, by name, for people pickers. The runtime
 * cannot read `users`; `auth.tenant_members()` returns only the current tenant's members, and only
 * to an active member of it (ADR-0020, ADR-0025).
 */
@Controller('v1')
export class MembersController {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  @Get('tenants/:tenantId/members')
  @RequireAction('tenant.read')
  async list(
    @Req() req: AppRequest,
    @Param('tenantId') _id: string,
  ): Promise<z.infer<typeof MemberList>> {
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    const rows = await withTenantTx(
      this.db,
      scope,
      async (trx) =>
        (
          await sql<{
            user_id: string;
            display_name: string;
            role: z.infer<typeof MemberList>['items'][number]['role'];
            state: z.infer<typeof MemberList>['items'][number]['state'];
          }>`SELECT user_id, display_name, role, state FROM auth.tenant_members()`.execute(trx)
        ).rows,
    );
    return {
      items: rows.map((r) => ({
        userId: r.user_id,
        displayName: r.display_name,
        role: r.role,
        state: r.state,
      })),
    };
  }
}
