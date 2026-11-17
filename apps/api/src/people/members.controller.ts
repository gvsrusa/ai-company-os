import { Body, Controller, Get, Inject, Param, Put, Req } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import { MemberDesignRolesUpdate, type MemberList } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type DesignRole } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { recordChange } from '../audit/record.js';
import { RequireAction } from '../tenancy/tenant.guard.js';

type Member = z.infer<typeof MemberList>['items'][number];

/**
 * Member directory (ORG-001): who belongs to the tenant, by name, for people pickers. The runtime
 * cannot read `users`; `auth.tenant_members()` returns only the current tenant's members, and only
 * to an active member of it (ADR-0020, ADR-0025). Each member carries the design roles they hold
 * (DES-002), which owners and admins assign.
 */
@Controller('v1')
export class MembersController {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async members(trx: Transaction<Schema>): Promise<Member[]> {
    const [rows, roles] = await Promise.all([
      sql<{
        user_id: string;
        display_name: string;
        role: Member['role'];
        state: Member['state'];
      }>`SELECT user_id, display_name, role, state FROM auth.tenant_members()`.execute(trx),
      trx.selectFrom('member_roles').select(['user_id', 'role']).orderBy('role').execute(),
    ]);
    return rows.rows.map((r) => ({
      userId: r.user_id,
      displayName: r.display_name,
      role: r.role,
      state: r.state,
      designRoles: roles.filter((x) => x.user_id === r.user_id).map((x) => x.role),
    }));
  }

  @Get('tenants/:tenantId/members')
  @RequireAction('tenant.read')
  async list(
    @Req() req: AppRequest,
    @Param('tenantId') _id: string,
  ): Promise<z.infer<typeof MemberList>> {
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    return { items: await withTenantTx(this.db, scope, (trx) => this.members(trx)) };
  }

  /** Replaces a person's design roles (DES-002). Owners and admins only; audited. */
  @Put('tenants/:tenantId/members/:userId/design-roles')
  @RequireAction('member.roles')
  async setDesignRoles(
    @Req() req: AppRequest,
    @Param('tenantId') _id: string,
    @Param('userId') rawUser: string,
    @Body() raw: unknown,
  ): Promise<Member> {
    const userId = uuidParam('userId', rawUser);
    const input = parse(MemberDesignRolesUpdate, raw);
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    return withTenantTx(this.db, scope, async (trx) => {
      // People only: the service principal never holds a design role.
      const m = await trx
        .selectFrom('memberships')
        .select('role')
        .where('user_id', '=', userId)
        .where('role', '<>', 'service')
        .executeTakeFirst();
      if (!m) throw new DomainError('not_found', 'That person is not a member of this tenant.');
      const current = (
        await trx.selectFrom('member_roles').select('role').where('user_id', '=', userId).execute()
      ).map((r) => r.role);
      const added = input.roles.filter((r) => !current.includes(r));
      const removed = current.filter((r) => !input.roles.includes(r));
      if (removed.length)
        await trx
          .deleteFrom('member_roles')
          .where('user_id', '=', userId)
          .where('role', 'in', removed)
          .execute();
      for (const role of added as DesignRole[])
        await trx
          .insertInto('member_roles')
          .values({ tenant_id: scope.tenantId, user_id: userId, role, assigned_by: scope.userId })
          // A concurrent identical assignment already holds the role: nothing to add.
          .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'role']).doNothing())
          .execute();
      if (added.length || removed.length)
        await recordChange(trx, {
          tenantId: scope.tenantId,
          actorId: scope.userId,
          correlationId: req.correlationId,
          action: 'member.design_roles_changed',
          resourceType: 'membership',
          resourceId: userId,
          metadata: { added, removed, roles: input.roles },
          event: {
            type: 'MemberDesignRolesChanged',
            version: 1,
            payload: { id: userId, roles: input.roles },
          },
        });
      const me = (await this.members(trx)).find((x) => x.userId === userId);
      if (!me) throw new DomainError('not_found', 'That person is not a member of this tenant.');
      return me;
    });
  }
}
