/**
 * Stable application error codes (SAD §8.3). HTTP mapping lives in the API layer;
 * the domain only names what went wrong.
 */
export const ERROR_CODES = {
  validation_failed: 400,
  invalid_cursor: 400,
  tenant_context_required: 400,
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  /** A gated action has no approved request yet (ADR-0033). Listed before conflict so that a
   * generic 409 still maps to conflict. */
  approval_required: 409,
  /** The action needs an integration connection that is missing or not active. */
  integration_not_connected: 409,
  /** A protected merge needs a fresh impact check, clean or with a recorded exception (ADR-0063). */
  contract_evidence_required: 409,
  /** The impact check a merge is bound to no longer describes the pull request (ADR-0063). */
  contract_evidence_stale: 409,
  /** A required CI check of the repository has no completed success at the head (ADR-0079). */
  required_checks_unmet: 409,
  /** The required-check policy or the qualifying runs a merge is bound to changed (ADR-0079). */
  required_checks_stale: 409,
  /** The approved change proposal no longer describes what a gated publication would change:
   * versions, pins, consumers or outcomes moved, or it predates per-version evidence (ADR-0070). */
  publication_evidence_stale: 409,
  /** The project's hard monthly model-spend limit has nothing left for this work (ADR-0069). */
  project_spend_limit_exceeded: 409,
  /** A paid model call whose cost cannot be bounded before it is sent, on a capped project
   * (ADR-0069): no enforced output ceiling, or a paid private-pool route. */
  model_cost_unbounded: 409,
  /** A hard limit below what the month already settled or holds (ADR-0069). */
  spend_limit_below_obligations: 409,
  /** The pull request head or CI read a reviewer accepted is no longer current (ADR-0080). */
  review_observation_stale: 409,
  conflict: 409,
  precondition_failed: 412,
  payload_too_large: 413,
  idempotency_key_reuse: 422,
  /** Two records that cannot be compared (e.g. deployments of different applications). */
  not_comparable: 422,
  /** A signal, change record or evidence of another application or environment (ADR-0064). */
  verification_out_of_scope: 422,
  precondition_required: 428,
  rate_limited: 429,
  internal_error: 500,
  /** The agent's private worker pool has not been seen recently (RUN-012). Listed before
   * not_ready so that a generic 503 still maps to not_ready. */
  pool_offline: 503,
  /** Browser push is off: the deployment has no VAPID keys (ADR-0058). Listed before not_ready
   * so that a generic 503 still maps to not_ready. */
  push_not_configured: 503,
  not_ready: 503,
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export class DomainError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly detail: string,
    readonly extra: Readonly<Record<string, unknown>> = {},
  ) {
    super(`${code}: ${detail}`);
    this.name = 'DomainError';
  }

  get status(): number {
    return ERROR_CODES[this.code];
  }
}
