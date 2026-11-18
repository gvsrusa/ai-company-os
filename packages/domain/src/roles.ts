export const ROLES = ['owner', 'admin', 'member', 'auditor'] as const;
export type Role = (typeof ROLES)[number];

export const MEMBERSHIP_STATES = ['invited', 'active', 'suspended'] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

/**
 * The per-tenant service principal's membership role (ADR-0036). It is not a person's role: it
 * cannot be invited, never logs in, and the authz matrix grants it only background actions.
 */
export const SERVICE_ROLE = 'service' as const;
export type PrincipalRole = Role | typeof SERVICE_ROLE;

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}
