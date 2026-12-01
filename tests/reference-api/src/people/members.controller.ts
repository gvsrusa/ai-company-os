import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Req,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  MemberDesignRolesUpdate,
  MemberReinstate,
  MemberSuspend,
  type MemberList,
  type MemberReinstatementImpact,
  type MemberSuspensionImpact,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, isRole } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type DesignRole } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, requireTenant, type AppRequest } from '../common/request-context.js';
import { parse, uuidParam } from '../common/validation.js';
import { etagFor, expectedVersion } from '../common/http.js';
import { recordChange } from '../audit/record.js';
import { RequireAction } from '../tenancy/tenant.guard.js';
import { REVIEW_ROLES } from '../common/review-authority.js';
import { plansHeldBy } from '../operations/plan-ready.js';

/** At most this many open named reviews are listed before a suspension. */
const MAX_REVIEWS = 100;
const notMember = () => new DomainError('not_found', 'That person is not a member of this tenant.');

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

  /**
   * The directory. `suspensions`: include who suspended (or reinstated) a member and why, which
   * only owners and admins see (ADR-0096, ADR-0101); everyone sees the membership state.
   */
  private async members(trx: Transaction<Schema>, suspensions = true): Promise<Member[]> {
    const [rows, roles, versions, latest, restored] = await Promise.all([
      sql<{
        user_id: string;
        display_name: string;
        role: Member['role'];
        state: Member['state'];
      }>`SELECT user_id, display_name, role, state FROM auth.tenant_members()`.execute(trx),
      trx.selectFrom('member_roles').select(['user_id', 'role']).orderBy('role').execute(),
      trx.selectFrom('memberships').select(['user_id', 'version']).execute(),
      // The latest suspension of each person (ADR-0096).
      suspensions
        ? trx
            .selectFrom('membership_suspensions')
            .select(['user_id', 'suspended_by', 'reason', 'created_at'])
            .distinctOn('user_id')
            .orderBy('user_id')
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : Promise.resolve([]),
      // The latest reinstatement of each person (ADR-0101).
      suspensions
        ? trx
            .selectFrom('membership_reinstatements')
            .select(['user_id', 'reinstated_by', 'reason', 'created_at'])
            .distinctOn('user_id')
            .orderBy('user_id')
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : Promise.resolve([]),
    ]);
    const version = new Map(versions.map((v) => [v.user_id, v.version]));
    const suspended = new Map(latest.map((x) => [x.user_id, x]));
    const reinstated = new Map(restored.map((x) => [x.user_id, x]));
    return rows.rows.map((r) => {
      const x = r.state === 'suspended' ? suspended.get(r.user_id) : undefined;
      const y = r.state === 'active' ? reinstated.get(r.user_id) : undefined;
      return {
        userId: r.user_id,
        displayName: r.display_name,
        role: r.role,
        state: r.state,
        designRoles: roles.filter((x) => x.user_id === r.user_id).map((x) => x.role),
        version: version.get(r.user_id) ?? 1,
        suspension: x
          ? { by: x.suspended_by, reason: x.reason, at: x.created_at.toISOString() }
          : null,
        reinstatement: y
          ? { by: y.reinstated_by, reason: y.reason, at: y.created_at.toISOString() }
          : null,
      };
    });
  }

  /** Why this membership cannot be suspended by the caller now, or null (ADR-0096). */
  private static blocked(m: Member, callerId: string): string | null {
    if (m.userId === callerId)
      return 'You cannot suspend yourself. Another owner can suspend your membership.';
    if (m.state !== 'active') return `This membership is ${m.state}, not active.`;
    return null;
  }

  /** Open tasks naming this person reviewer: they need reassignment once the person is gone. */
  private async namedReviews(trx: Transaction<Schema>, userId: string) {
    const rows = await trx
      .selectFrom('tasks as t')
      .innerJoin('companies as c', 'c.id', 't.company_id')
      .select(['t.id', 't.title', 't.state', 't.company_id', 'c.name as company_name'])
      .where('t.reviewer_user_id', '=', userId)
      .where('t.state', 'not in', ['accepted', 'cancelled'])
      .orderBy('t.updated_at', 'desc')
      .orderBy('t.id', 'desc')
      .limit(MAX_REVIEWS + 1)
      .execute();
    return {
      namedReviews: rows.slice(0, MAX_REVIEWS).map((t) => ({
        taskId: t.id,
        title: t.title,
        state: t.state,
        companyId: t.company_id,
        companyName: t.company_name,
      })),
      namedReviewsTruncated: rows.length > MAX_REVIEWS,
    };
  }

  /** ADR-0145: ready plans whose decision waits for this person (read-only). */
  private static async readyPlans(trx: Transaction<Schema>, userId: string) {
    const r = await plansHeldBy(trx, userId, MAX_REVIEWS);
    return { readyPlans: r.plans, readyPlansTruncated: r.truncated };
  }

  /**
   * Before an owner confirms a suspension (ADR-0096): the member, whether they can be suspended,
   * and the open tasks naming them reviewer. Owners only; the service identity is not a member
   * here (404), like any id outside the tenant.
   */
  @Get('tenants/:tenantId/members/:userId/suspension')
  @RequireAction('member.suspend')
  async suspensionImpact(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('tenantId') _id: string,
    @Param('userId') rawUser: string,
  ): Promise<z.infer<typeof MemberSuspensionImpact>> {
    const userId = uuidParam('userId', rawUser);
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    return withTenantTx(this.db, scope, async (trx) => {
      const member = (await this.members(trx)).find((m) => m.userId === userId);
      if (!member) throw notMember();
      const blockedReason = MembersController.blocked(member, scope.userId);
      res.setHeader('ETag', etagFor(member.version));
      return {
        member,
        canSuspend: blockedReason === null,
        blockedReason,
        ...(await this.namedReviews(trx, userId)),
        ...(await MembersController.readyPlans(trx, userId)),
      };
    });
  }

  /**
   * Suspends an active teammate (ADR-0096). Owners only, If-Match on the member's version. The
   * membership state, its version and the suspension record (actor, reason) change together in
   * auth.suspend_member, behind a per-tenant lock on owner membership changes; the audit and
   * outbox events commit with them. Their tasks, receipts and audit attribution are untouched;
   * TenantGuard refuses their next request in this tenant (404), sessions included.
   */
  @Post('tenants/:tenantId/members/:userId/suspension')
  @HttpCode(200)
  @RequireAction('member.suspend')
  async suspend(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('tenantId') _id: string,
    @Param('userId') rawUser: string,
    @Body() raw: unknown,
  ): Promise<Member> {
    const userId = uuidParam('userId', rawUser);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(MemberSuspend, raw);
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    const member = await withTenantTx(this.db, scope, async (trx) => {
      const reviews = await this.namedReviews(trx, userId);
      const plans = await MembersController.readyPlans(trx, userId);
      const r = await sql<{
        outcome: string;
        version: number | null;
        suspension_id: string | null;
      }>`SELECT outcome, version, suspension_id
           FROM auth.suspend_member(${userId}::uuid, ${expected > 2147483647 ? 0 : expected}::integer, ${input.reason})`.execute(
        trx,
      );
      const o = r.rows[0];
      switch (o?.outcome) {
        case 'suspended':
          break;
        case 'forbidden':
          // Another owner suspended the caller first (they raced): the caller is no owner now.
          throw new DomainError('forbidden', 'Only an active owner can suspend a member.');
        case 'not_found':
          throw notMember();
        case 'service':
          throw new DomainError(
            'forbidden',
            'The organization’s service identity is not a person and cannot be suspended.',
          );
        case 'self':
          throw new DomainError(
            'conflict',
            'You cannot suspend yourself. Another owner can suspend your membership.',
          );
        case 'stale':
          throw new DomainError(
            'precondition_failed',
            'This membership changed since you opened it. Reload to see its current state.',
          );
        case 'not_active':
          throw new DomainError(
            'conflict',
            'This membership is not active, so it cannot be suspended.',
          );
        default:
          throw new Error(`unexpected suspension outcome ${String(o?.outcome)}`);
      }
      await recordChange(trx, {
        tenantId: scope.tenantId,
        actorId: scope.userId,
        correlationId: req.correlationId,
        action: 'member.suspended',
        resourceType: 'membership',
        resourceId: userId,
        metadata: {
          suspensionId: o.suspension_id,
          version: o.version,
          openNamedReviews: reviews.namedReviews.length,
          openNamedReviewsTruncated: reviews.namedReviewsTruncated,
          heldReadyPlans: plans.readyPlans.length,
          heldReadyPlansTruncated: plans.readyPlansTruncated,
        },
        event: {
          type: 'MemberSuspended',
          version: o.version ?? 1,
          payload: { id: userId, suspensionId: o.suspension_id },
        },
      });
      const m = (await this.members(trx)).find((x) => x.userId === userId);
      if (!m) throw notMember();
      return m;
    });
    res.setHeader('ETag', etagFor(member.version));
    res.setHeader('Cache-Control', 'no-store');
    return member;
  }

  /** The suspension a suspended person is in: their latest one no reinstatement ended. */
  private static async openSuspension(trx: Transaction<Schema>, userId: string) {
    return trx
      .selectFrom('membership_suspensions as s')
      .select(['s.id', 's.suspended_by', 's.created_at'])
      .where('s.user_id', '=', userId)
      .where(({ not, exists, selectFrom }) =>
        not(
          exists(
            selectFrom('membership_reinstatements as r')
              .select('r.id')
              .whereRef('r.tenant_id', '=', 's.tenant_id')
              .whereRef('r.suspension_id', '=', 's.id'),
          ),
        ),
      )
      .orderBy('s.created_at', 'desc')
      .orderBy('s.id', 'desc')
      .limit(1)
      .executeTakeFirst();
  }

  /**
   * Before an owner confirms a reinstatement (ADR-0101): the member with the role and design
   * roles they keep, whether they can be reinstated, whether the role is elevated (owner or
   * admin: the confirmation must name it) and the open tasks still naming them reviewer, which
   * become theirs to decide again. A task reassigned during the suspension names someone else
   * and is not listed. Owners only; the service identity and ids outside the tenant are 404.
   */
  @Get('tenants/:tenantId/members/:userId/reinstatement')
  @RequireAction('member.suspend')
  async reinstatementImpact(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('tenantId') _id: string,
    @Param('userId') rawUser: string,
  ): Promise<z.infer<typeof MemberReinstatementImpact>> {
    const userId = uuidParam('userId', rawUser);
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    return withTenantTx(this.db, scope, async (trx) => {
      const member = (await this.members(trx)).find((m) => m.userId === userId);
      if (!member) throw notMember();
      const blockedReason =
        member.state !== 'suspended'
          ? `This membership is ${member.state}, not suspended.`
          : !(await MembersController.openSuspension(trx, userId))
            ? 'This membership has no recorded suspension to end, so it cannot be reinstated here.'
            : null;
      res.setHeader('ETag', etagFor(member.version));
      return {
        member,
        canReinstate: blockedReason === null,
        blockedReason,
        elevatedRole: member.role === 'owner' || member.role === 'admin',
        roleCanReview: (REVIEW_ROLES as readonly string[]).includes(member.role),
        ...(await this.namedReviews(trx, userId)),
        roleCanApplyPlans: isRole(member.role) && can(member.role, 'task.write'),
        ...(await MembersController.readyPlans(trx, userId)),
      };
    });
  }

  /**
   * Reinstates a suspended teammate (ADR-0101). Owners only, If-Match on the member's version,
   * a reason, and for an owner or admin membership `confirmRole` naming that role. The existing
   * membership is restored in auth.reinstate_member, behind the same per-tenant lock as
   * suspension: same identity and role, version incremented, and an immutable reinstatement
   * record tied to the suspension it ends. The audit and outbox events commit with it; the reason
   * stays in the record (owners and admins see it in the directory). Review eligibility is not
   * stored anywhere: tasks still naming them become theirs again; reassigned ones stay reassigned.
   */
  @Post('tenants/:tenantId/members/:userId/reinstatement')
  @HttpCode(200)
  @RequireAction('member.suspend')
  async reinstate(
    @Req() req: AppRequest,
    @Res({ passthrough: true }) res: Response,
    @Param('tenantId') _id: string,
    @Param('userId') rawUser: string,
    @Body() raw: unknown,
  ): Promise<Member> {
    const userId = uuidParam('userId', rawUser);
    const expected = expectedVersion(req.header('if-match'));
    const input = parse(MemberReinstate, raw);
    const scope = { userId: requireActor(req).userId, tenantId: requireTenant(req).tenantId };
    const member = await withTenantTx(this.db, scope, async (trx) => {
      const r = await sql<{
        outcome: string;
        version: number | null;
        reinstatement_id: string | null;
        suspension_id: string | null;
      }>`SELECT outcome, version, reinstatement_id, suspension_id
           FROM auth.reinstate_member(${userId}::uuid, ${expected > 2147483647 ? 0 : expected}::integer, ${input.reason},
                                      ${input.confirmRole ?? null}::text)`.execute(trx);
      const o = r.rows[0];
      switch (o?.outcome) {
        case 'reinstated':
          break;
        case 'forbidden':
          // Another owner suspended the caller first: the caller is no active owner now.
          throw new DomainError('forbidden', 'Only an active owner can reinstate a member.');
        case 'not_found':
          throw notMember();
        case 'service':
          throw new DomainError(
            'forbidden',
            'The organization’s service identity is not a person and cannot be reinstated.',
          );
        case 'stale':
          throw new DomainError(
            'precondition_failed',
            'This membership changed since you opened it. Reload to see its current state.',
          );
        case 'not_suspended':
          throw new DomainError(
            'conflict',
            'This membership is not suspended, so there is nothing to reinstate.',
          );
        case 'no_record':
          throw new DomainError(
            'conflict',
            'This membership has no recorded suspension to end, so it cannot be reinstated here.',
          );
        case 'confirm_role': {
          const message = 'Confirm that their owner or admin access is restored.';
          throw new DomainError(
            'validation_failed',
            'Reinstating an owner or admin restores that access; confirm the role to restore it.',
            { errors: [{ path: 'confirmRole', message }] },
          );
        }
        default:
          throw new Error(`unexpected reinstatement outcome ${String(o?.outcome)}`);
      }
      const m = (await this.members(trx)).find((x) => x.userId === userId);
      if (!m) throw notMember();
      const reviews = await this.namedReviews(trx, userId);
      await recordChange(trx, {
        tenantId: scope.tenantId,
        actorId: scope.userId,
        correlationId: req.correlationId,
        action: 'member.reinstated',
        resourceType: 'membership',
        resourceId: userId,
        metadata: {
          reinstatementId: o.reinstatement_id,
          suspensionId: o.suspension_id,
          version: o.version,
          role: m.role,
          designRoles: m.designRoles,
          openNamedReviews: reviews.namedReviews.length,
          openNamedReviewsTruncated: reviews.namedReviewsTruncated,
        },
        event: {
          type: 'MemberReinstated',
          version: o.version ?? 1,
          payload: {
            id: userId,
            reinstatementId: o.reinstatement_id,
            suspensionId: o.suspension_id,
          },
        },
      });
      return m;
    });
    res.setHeader('ETag', etagFor(member.version));
    res.setHeader('Cache-Control', 'no-store');
    return member;
  }

  @Get('tenants/:tenantId/members')
  @RequireAction('tenant.read')
  async list(
    @Req() req: AppRequest,
    @Param('tenantId') _id: string,
  ): Promise<z.infer<typeof MemberList>> {
    const t = requireTenant(req);
    const scope = { userId: requireActor(req).userId, tenantId: t.tenantId };
    const reasons = t.role === 'owner' || t.role === 'admin';
    return { items: await withTenantTx(this.db, scope, (trx) => this.members(trx, reasons)) };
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
      // Serialize replacements across both API runtimes so two concurrent edits cannot merge.
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`design-roles:${scope.tenantId}:${userId}`}, 0))`.execute(
        trx,
      );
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
