import type { EmployeeMcpToolAccess } from '@aicos/contracts';

/** One line of the review before Save: what changes for this employee on this server. */
export interface GrantChange {
  name: string;
  change: 'add' | 'remove';
  /** After saving, the employee can call it in a fresh run. */
  effectiveAfter: boolean;
  /** Before saving it was effective: a removal takes access away. */
  losesAccess: boolean;
  /** Not read-only: every call becomes an approval request (`mcp.call`). */
  approvalRequired: boolean;
  /** Why an added tool will still not be usable, in plain words. */
  blockedBy: string | null;
}

const BLOCKED: Record<EmployeeMcpToolAccess['reason'], string | null> = {
  effective: null,
  not_requested: null,
  not_discovered: 'the server no longer offers it',
  connection_inactive: 'the connection is not active',
  policy_denies: 'the company execution policy does not allow it',
};

/** The tools a person has ticked, compared with what the employee holds now. */
export function grantChanges(tools: EmployeeMcpToolAccess[], selected: string[]): GrantChange[] {
  const chosen = new Set(selected);
  const changes: GrantChange[] = [];
  for (const t of tools) {
    if (t.requested === chosen.has(t.name)) continue;
    const add = !t.requested;
    const usable = t.discovered && t.policyPermitted && t.reason !== 'connection_inactive';
    changes.push({
      name: t.name,
      change: add ? 'add' : 'remove',
      effectiveAfter: add && usable,
      losesAccess: !add && t.effective,
      approvalRequired: t.approvalRequired,
      blockedBy: add && !usable ? BLOCKED[t.reason] : null,
    });
  }
  return changes;
}

/** One short sentence for a tool's current state, shown beside its checkbox. */
export function accessText(t: EmployeeMcpToolAccess): string {
  if (t.effective)
    return t.approvalRequired ? 'Effective: each call needs approval' : 'Effective: read-only';
  switch (t.reason) {
    case 'not_requested':
      return 'Not granted';
    case 'not_discovered':
      return 'Granted, but the server no longer offers it';
    case 'connection_inactive':
      return t.requested ? 'Granted, but the connection is not active' : 'Connection not active';
    case 'policy_denies':
      return t.requested
        ? 'Granted, but the execution policy denies it'
        : 'The execution policy denies it';
    default:
      return 'Not effective';
  }
}
