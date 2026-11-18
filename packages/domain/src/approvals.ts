/**
 * Gated high-risk actions (PRD ORG-005, OPS-003, NFR-002; SAD §9.2; ADR-0033).
 *
 * An action is open text validated against a registry in code. The names the platform can
 * execute are listed here so the worker, the API and the tool catalog agree on them; the API
 * holds the executor for each.
 */
export const APPROVAL_ACTIONS = [
  'pull_request.merge',
  'http.write',
  'mcp.call',
  'data.export',
  'deployment.promote',
  'architecture.reuse',
  'contract.retire_exception',
  'change.implement',
] as const;
export type ApprovalActionName = (typeof APPROVAL_ACTIONS)[number];
export const isApprovalAction = (v: unknown): v is ApprovalActionName =>
  typeof v === 'string' && (APPROVAL_ACTIONS as readonly string[]).includes(v);

export const APPROVAL_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'expired',
  'revoked',
  'executed',
  'failed',
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Minimum tenant role an approver needs. Auditors never approve. */
export const APPROVER_ROLES = ['owner', 'admin', 'member'] as const;
export type ApproverRole = (typeof APPROVER_ROLES)[number];

export interface ApprovalPolicyRule {
  requiredApprovals: number;
  approverRole: ApproverRole;
  expiresAfterHours: number;
}

/**
 * Conservative defaults, returned when a company has not set a policy for the action (no row is
 * written on read). Version 0 means "the default"; the first stored policy is version 1.
 */
export const DEFAULT_APPROVAL_POLICY: Readonly<ApprovalPolicyRule> = Object.freeze({
  requiredApprovals: 1,
  approverRole: 'admin',
  expiresAfterHours: 72,
});
export const DEFAULT_POLICY_VERSION = 0;

const RANK: Record<string, number> = { owner: 3, admin: 2, member: 1 };

/** Whether a tenant role meets the policy's approver role (owner ≥ admin ≥ member). */
export function roleMeets(role: string, approverRole: ApproverRole): boolean {
  return (RANK[role] ?? 0) >= (RANK[approverRole] ?? Number.POSITIVE_INFINITY);
}

/** Deterministic JSON (sorted keys) used for target digests and idempotency hashes. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v)
      // Like JSON/jsonb: a key whose value is undefined does not exist.
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v) ?? 'null';
}
