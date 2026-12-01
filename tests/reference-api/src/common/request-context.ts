import type { Request } from 'express';
import type { Role } from '@aicos/domain';
import type { BuildCaller } from '../reuse/grants.service.js';

export interface Actor {
  userId: string;
  issuer: string;
  subject: string;
}

export interface TenantContext {
  tenantId: string;
  role: Role;
}

/** Request augmented by middleware/guards. Fields are set only after verification. */
export interface AppRequest extends Request {
  correlationId: string;
  actor?: Actor;
  tenant?: TenantContext;
  /**
   * A deployed application calling with its own build token (ADR-0038 decision 4), set instead
   * of `actor`/`tenant` on the routes that accept one. It acts as the tenant's service principal.
   */
  build?: BuildCaller & { principalId: string };
}

export function requireActor(req: AppRequest): Actor {
  if (!req.actor) throw new Error('actor missing: AuthGuard did not run');
  return req.actor;
}

export function requireTenant(req: AppRequest): TenantContext {
  if (!req.tenant) throw new Error('tenant missing: TenantGuard did not run');
  return req.tenant;
}
