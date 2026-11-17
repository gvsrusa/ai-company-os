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
  conflict: 409,
  precondition_failed: 412,
  payload_too_large: 413,
  idempotency_key_reuse: 422,
  precondition_required: 428,
  rate_limited: 429,
  internal_error: 500,
  /** The agent's private worker pool has not been seen recently (RUN-012). Listed before
   * not_ready so that a generic 503 still maps to not_ready. */
  pool_offline: 503,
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
