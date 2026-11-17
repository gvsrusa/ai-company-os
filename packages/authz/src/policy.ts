import type { Role } from '@aicos/domain';

export const ACTIONS = [
  'tenant.read',
  'company.create',
  'company.read',
  'company.update',
  'project.create',
  'project.read',
  'catalog.read',
  'catalog.write',
] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * M1 role matrix. Deny by default: anything not listed is refused.
 * owner/admin: full M1 surface. member: read + create projects. auditor: read-only.
 * Job titles grant nothing (SAD §5.2); only tenant membership role is evaluated here,
 * after the caller's active membership has been verified server-side.
 */
const MATRIX: Readonly<Record<Role, ReadonlySet<Action>>> = {
  owner: new Set(ACTIONS),
  admin: new Set(ACTIONS),
  member: new Set<Action>([
    'tenant.read',
    'company.read',
    'project.read',
    'project.create',
    'catalog.read',
    'catalog.write',
  ]),
  auditor: new Set<Action>(['tenant.read', 'company.read', 'project.read', 'catalog.read']),
};

export function can(role: Role, action: Action): boolean {
  return MATRIX[role]?.has(action) ?? false;
}
