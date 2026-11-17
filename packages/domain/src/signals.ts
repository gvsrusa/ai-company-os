/**
 * Operational signals, remediation change records and policy attestations (PRD OPS-004, OPS-005,
 * OPS-006; ADR-0041). Mirrored by CHECK constraints and triggers in migration 0024.
 */
export const SIGNAL_KINDS = ['incident', 'alert', 'vulnerability', 'test_failure'] as const;
export type SignalKind = (typeof SIGNAL_KINDS)[number];

/** Highest first. */
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** A company's default threshold: signals at or above it create a remediation task. */
export const DEFAULT_SEVERITY_THRESHOLD: Severity = 'high';

/** Whether `severity` is at or above `threshold` (critical ≥ high ≥ medium ≥ low ≥ info). */
export function severityAtLeast(severity: Severity, threshold: Severity): boolean {
  return SEVERITIES.indexOf(severity) <= SEVERITIES.indexOf(threshold);
}

/** How a signal arrived. */
export const SIGNAL_ORIGINS = ['api', 'webhook', 'github_dependabot'] as const;
export type SignalOrigin = (typeof SIGNAL_ORIGINS)[number];

export const SIGNAL_STATUSES = ['open', 'closed'] as const;
export type SignalStatus = (typeof SIGNAL_STATUSES)[number];

/**
 * GitHub advisory severities (`low|medium|high|critical`; GHSA also says `moderate`). Anything
 * GitHub adds later is treated as `high` so an unknown rating is never under-reported.
 */
export function githubSeverity(value: unknown): Severity {
  switch (value) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'high';
    case 'medium':
    case 'moderate':
      return 'medium';
    case 'low':
      return 'low';
    default:
      return 'high';
  }
}

export const CHANGE_RISKS = ['low', 'medium', 'high'] as const;
export type ChangeRisk = (typeof CHANGE_RISKS)[number];

export const CHANGE_STATUSES = [
  'draft',
  'approved',
  'implemented',
  'verified',
  'rolled_back',
] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

/** Allowed change-record transitions (also enforced by a trigger). */
export const CHANGE_TRANSITIONS: Readonly<Record<ChangeStatus, readonly ChangeStatus[]>> = {
  draft: ['approved'],
  approved: ['implemented'],
  implemented: ['verified', 'rolled_back'],
  verified: ['rolled_back'],
  rolled_back: [],
};

/** What an owner or admin periodically attests was reviewed (OPS-006). */
export const ATTESTATION_SUBJECTS = [
  'approval_policy',
  'execution_policy',
  'access_grants',
  'worker_pools',
] as const;
export type AttestationSubject = (typeof ATTESTATION_SUBJECTS)[number];
export const DEFAULT_ATTESTATION_DAYS = 90;
export const MAX_ATTESTATION_DAYS = 366;

/** Outcome of reading a repository's Dependabot alerts. */
export const SECURITY_SYNC_OUTCOMES = ['synced', 'partial', 'not_enabled', 'failed'] as const;
export type SecuritySyncOutcome = (typeof SECURITY_SYNC_OUTCOMES)[number];
