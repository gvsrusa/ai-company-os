import type { Request } from 'express';
import type { Role } from '@aicos/domain';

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
}

export function requireActor(req: AppRequest): Actor {
  if (!req.actor) throw new Error('actor missing: AuthGuard did not run');
  return req.actor;
}

export function requireTenant(req: AppRequest): TenantContext {
  if (!req.tenant) throw new Error('tenant missing: TenantGuard did not run');
  return req.tenant;
}
