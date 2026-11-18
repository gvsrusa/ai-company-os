/**
 * Company and department blueprints (PRD ORG-006; ADR-0042). Mirrored by CHECK constraints in
 * migration 0026. A blueprint version is an immutable capture of a company's structure; applying
 * it creates what is missing and reports what is already present, so re-applying creates nothing.
 */
export const BLUEPRINT_ITEM_KINDS = [
  'department',
  'agent',
  'execution_policy',
  'approval_policy',
  'project',
  'requirement',
  'task',
] as const;
export type BlueprintItemKind = (typeof BLUEPRINT_ITEM_KINDS)[number];

/**
 * - create: missing, created by the apply;
 * - present: created earlier from a blueprint with the same template key;
 * - kept: a company policy already set (not the default) is kept, never overwritten;
 * - weakens: the blueprint's policy is weaker than the company's effective (default) policy; not
 *   applied unless the request explicitly allows weaker policies;
 * - conflict: something else holds the slug; nothing is applied while any conflict remains.
 */
export const BLUEPRINT_PLAN_ACTIONS = ['create', 'present', 'kept', 'weakens', 'conflict'] as const;
export type BlueprintPlanAction = (typeof BLUEPRINT_PLAN_ACTIONS)[number];

/** Capture limits: a blueprint is a template, not a copy of a company's history. */
export const BLUEPRINT_LIMITS = {
  departments: 200,
  agents: 200,
  projects: 100,
  requirementsPerProject: 200,
  tasksPerProject: 200,
} as const;

/** Template keys: stable across captures, unique per company where applied. */
export const BLUEPRINT_KEY_PATTERN = /^[a-z_]+:[A-Za-z0-9._:/-]{1,280}$/;

const APPROVER_RANK: Record<string, number> = { owner: 3, admin: 2, member: 1 };

export interface ApprovalPolicyShape {
  requiredApprovals: number;
  approverRole: string;
  expiresAfterHours: number;
  /** deployment.promote only; null or absent: production only. */
  gatedEnvironments?: readonly string[] | null;
}

/**
 * How `wanted` would weaken the `effective` approval policy: fewer approvals, a lower approver
 * role, a longer expiry, or fewer gated environments. Empty: equal or stricter.
 */
export function approvalPolicyWeakenings(
  effective: ApprovalPolicyShape,
  wanted: ApprovalPolicyShape,
  defaultGated: readonly string[] = ['production'],
): string[] {
  const out: string[] = [];
  if (wanted.requiredApprovals < effective.requiredApprovals)
    out.push(`requiredApprovals ${effective.requiredApprovals} → ${wanted.requiredApprovals}`);
  if ((APPROVER_RANK[wanted.approverRole] ?? 0) < (APPROVER_RANK[effective.approverRole] ?? 0))
    out.push(`approverRole ${effective.approverRole} → ${wanted.approverRole}`);
  if (wanted.expiresAfterHours > effective.expiresAfterHours)
    out.push(`expiresAfterHours ${effective.expiresAfterHours} → ${wanted.expiresAfterHours}`);
  const have = effective.gatedEnvironments ?? defaultGated;
  const want = new Set(wanted.gatedEnvironments ?? defaultGated);
  const dropped = have.filter((e) => !want.has(e));
  if (dropped.length) out.push(`gatedEnvironments no longer gate ${dropped.join(', ')}`);
  return out;
}

export interface ExecutionPolicyShape {
  allowedTools: readonly string[];
  allowedModelRoutes: readonly string[];
  maxSteps: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  maxDurationSeconds: number;
  maxCostMicros: number;
}

/**
 * How `wanted` would weaken the `effective` execution policy: more tools or model routes, or a
 * higher limit. Empty: equal or stricter. (Routing mode only orders allowed routes.)
 */
export function executionPolicyWeakenings(
  effective: ExecutionPolicyShape,
  wanted: ExecutionPolicyShape,
): string[] {
  const out: string[] = [];
  const added = (have: readonly string[], want: readonly string[]) =>
    want.filter((x) => !have.includes(x));
  const tools = added(effective.allowedTools, wanted.allowedTools);
  if (tools.length) out.push(`allowedTools adds ${tools.join(', ')}`);
  const routes = added(effective.allowedModelRoutes, wanted.allowedModelRoutes);
  if (routes.length) out.push(`allowedModelRoutes adds ${routes.join(', ')}`);
  for (const k of [
    'maxSteps',
    'maxToolCalls',
    'maxTotalTokens',
    'maxDurationSeconds',
    'maxCostMicros',
  ] as const)
    if (wanted[k] > effective[k]) out.push(`${k} ${effective[k]} → ${wanted[k]}`);
  return out;
}
