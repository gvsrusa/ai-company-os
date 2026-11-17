import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Kysely } from 'kysely';
import { can, type Action } from '@aicos/authz';
import { DomainError, isRole } from '@aicos/domain';
import { membershipRole, withUserTx, type DB as Schema } from '@aicos/database';
import { DB } from '../tokens.js';
import { requireActor, type AppRequest } from '../common/request-context.js';
import { uuidParam } from '../common/validation.js';

const ACTION = 'aicos:action';
/** Declares the action a route performs; the guard resolves tenant + role and enforces it. */
export const RequireAction = (action: Action) => SetMetadata(ACTION, action);

/**
 * Resolves tenant context (ADR-0017): `:tenantId` path param, else `X-Tenant-Id` header.
 * Verifies the caller's *active* membership before any tenant data is touched.
 * Non-members receive the same 404 as a non-existent tenant (no existence oracle).
 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(DB) private readonly db: Kysely<Schema>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const action = this.reflector.get<Action | undefined>(ACTION, ctx.getHandler());
    if (!action) return true;
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const actor = requireActor(req);

    const fromPath = typeof req.params.tenantId === 'string' ? req.params.tenantId : undefined;
    const fromHeader = req.header('x-tenant-id');
    if (!fromPath && !fromHeader) {
      throw new DomainError(
        'tenant_context_required',
        'X-Tenant-Id header is required for this route.',
      );
    }
    const tenantId = uuidParam(fromPath ? 'tenantId' : 'X-Tenant-Id', fromPath ?? fromHeader);

    const role = await withUserTx(this.db, actor.userId, (trx) => membershipRole(trx, tenantId));
    if (!role || !isRole(role))
      throw new DomainError('not_found', 'The requested resource was not found.');
    if (!can(role, action))
      throw new DomainError('forbidden', 'Your role does not permit this action.');
    req.tenant = { tenantId, role };
    return true;
  }
}
