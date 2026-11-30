import { diffOpenApi } from '@aicos/backend-native';

/**
 * Conservative structural compatibility check between two OpenAPI 3.x contracts (LIF-006,
 * SAD §13.3). It flags changes that are known to break existing consumers, and reports
 * `unknown` where it cannot decide. It never claims semantic compatibility: "compatible" means
 * "no known breaking structural change found by these rules".
 */
export type Compatibility = 'compatible' | 'potentially_breaking' | 'breaking' | 'unknown';

export interface Finding {
  severity: 'breaking' | 'potentially_breaking' | 'unknown' | 'info';
  rule: string;
  location: string;
  message: string;
}

export interface DiffResult {
  compatibility: Compatibility;
  findings: Finding[];
  rulesVersion: string;
}

export const DIFF_RULES_VERSION = 'aicos-openapi-diff@1';
export function diffContracts(baseline: unknown, candidate: unknown): DiffResult {
  return JSON.parse(
    diffOpenApi(JSON.stringify(baseline) ?? 'null', JSON.stringify(candidate) ?? 'null'),
  ) as DiffResult;
}
