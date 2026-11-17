export const ROLES = ['owner', 'admin', 'member', 'auditor'] as const;
export type Role = (typeof ROLES)[number];

export const MEMBERSHIP_STATES = ['invited', 'active', 'suspended'] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as readonly string[]).includes(value);
}
