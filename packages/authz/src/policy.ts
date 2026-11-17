import type { Role } from '@aicos/domain';

export const ACTIONS = [
  'tenant.read',
  'company.create',
  'company.read',
  'company.update',
  'project.create',
  'project.read',
  /** Edit a project (name, status, objective link). */
  'project.update',
  /** Create and edit company objectives (ORG-003). */
  'objective.write',
  /** Create and edit project requirements and their trace links (WORK-004). */
  'requirement.write',
  /** Search and read company knowledge (restricted items: owners and admins only, KNW-009). */
  'knowledge.read',
  /** Record, edit (supersede) and invalidate company knowledge (KNW-001, KNW-008). */
  'knowledge.write',
  'catalog.read',
  'catalog.write',
  'agent.manage',
  'policy.manage',
  'task.write',
  'task.review',
  'run.start',
  'run.read',
  'integration.manage',
  'design.write',
  'design.review',
  'member.invite',
  /** Provider/approver side of reuse: grants, change approvals, credentials, capability delivery. */
  'reuse.decide',
  /** Read the tenant audit trail (owners, admins, auditors). */
  'audit.read',
  /** Read approval policies and gated-action requests (ORG-005, OPS-003). */
  'approval.read',
  /** Ask for a gated action (e.g. a pull request merge) to be approved. */
  'approval.request',
  /**
   * Decide or execute a gated action. The route only admits the role; the request's policy
   * (minimum approver role) and separation of duties are enforced on the record itself.
   */
  'approval.decide',
] as const;
export type Action = (typeof ACTIONS)[number];

/**
 * Role matrix. Deny by default: anything not listed is refused.
 * owner/admin: everything, including agent identities and the execution policy.
 * member: read, register catalog entries, plan objectives/projects, create/review tasks, start runs.
 * auditor: read-only.
 * Job titles grant nothing (SAD §5.2); only the verified tenant membership role is evaluated.
 */
const MATRIX: Readonly<Record<Role, ReadonlySet<Action>>> = {
  owner: new Set(ACTIONS),
  admin: new Set(ACTIONS),
  member: new Set<Action>([
    'tenant.read',
    'company.read',
    'project.read',
    'project.create',
    'project.update',
    'objective.write',
    'requirement.write',
    'knowledge.read',
    'knowledge.write',
    'catalog.read',
    'catalog.write',
    'task.write',
    'task.review',
    'run.start',
    'run.read',
    'design.write',
    'design.review',
    'approval.read',
    'approval.request',
    'approval.decide',
  ]),
  auditor: new Set<Action>([
    'tenant.read',
    'company.read',
    'project.read',
    'knowledge.read',
    'catalog.read',
    'run.read',
    'audit.read',
    'approval.read',
  ]),
};

export function can(role: Role, action: Action): boolean {
  return MATRIX[role]?.has(action) ?? false;
}
