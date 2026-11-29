import type { PrincipalRole } from '@aicos/domain';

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
  /** Assign or remove people's design roles (DES-002). Owners and admins only. */
  'member.roles',
  /** End a teammate's access by suspending their membership (ADR-0096). Owners only. */
  'member.suspend',
  /** Close a fenced task run whose outcome is unknown (ADR-0097). Owners only. */
  'run.abandon',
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
  /** Withdraw an open gated-action request before it executes (ADR-0075). Owners and admins. */
  'approval.revoke',
  /** Run a company's read-only database connector query (INT-007). */
  'integration.query',
  /** Report operational signals and record remediation change records (OPS-004, OPS-005). */
  'signal.write',
  /** Capture and apply company/department blueprints (ORG-006). Owners and admins only. */
  'blueprint.manage',
  /** Resolve a tracker sync conflict by picking a side (WORK-003). Owners and admins only. */
  'tracker.resolve',
  // ---- background actions of the per-tenant service principal only (ADR-0036)
  /** Deliver outbox events to event subscriptions (INT-012). */
  'events.relay',
  /** Reconcile integration state without a person (INT-011, Task 9). */
  'integration.reconcile',
  /** Ingest knowledge automatically (KNW, Task 9). */
  'knowledge.ingest',
  /** Record signals delivered to a signed signal webhook (OPS-004, Task 13). */
  'signals.ingest',
  /**
   * Record a deployed application's own builds and non-production deployment outcomes, for a
   * caller holding that application's build token (LIF-009; ADR-0038 decision 4).
   */
  'releases.ingest',
  /** Sync tracker links an `issues` webhook flagged, on a schedule (WORK-003; ADR-0042). */
  'tracker.sync',
] as const;
export type Action = (typeof ACTIONS)[number];

/** Actions only the service principal performs; no person's role includes them. */
export const SERVICE_ACTIONS = [
  'events.relay',
  'integration.reconcile',
  'knowledge.ingest',
  'signals.ingest',
  'releases.ingest',
  'tracker.sync',
] as const;
const PEOPLE_ACTIONS = ACTIONS.filter((a) => !(SERVICE_ACTIONS as readonly string[]).includes(a));
/** Actions only an owner performs (ADR-0096). */
export const OWNER_ACTIONS = ['member.suspend', 'run.abandon'] as const;
const ADMIN_ACTIONS = PEOPLE_ACTIONS.filter(
  (a) => !(OWNER_ACTIONS as readonly string[]).includes(a),
);

/**
 * Role matrix. Deny by default: anything not listed is refused.
 * owner/admin: everything, including agent identities and the execution policy; only an owner
 * suspends a membership (OWNER_ACTIONS).
 * member: read, register catalog entries, plan objectives/projects, create/review tasks, start runs.
 * auditor: read-only.
 * service: the per-tenant service principal (ADR-0036), only SERVICE_ACTIONS.
 * Job titles grant nothing (SAD §5.2); only the verified tenant membership role is evaluated.
 */
const MATRIX: Readonly<Record<PrincipalRole, ReadonlySet<Action>>> = {
  owner: new Set(PEOPLE_ACTIONS),
  admin: new Set(ADMIN_ACTIONS),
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
    'signal.write',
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
  /** The service principal: background work only, nothing a person does. */
  service: new Set<Action>(SERVICE_ACTIONS),
};

export function can(role: PrincipalRole, action: Action): boolean {
  return MATRIX[role]?.has(action) ?? false;
}
