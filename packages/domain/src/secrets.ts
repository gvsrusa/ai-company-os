/**
 * Tenant secret store (INT-001, ADR-0047). Secrets are company-scoped, write-only values that
 * records reference as `vault:<NAME>`; `env:<NAME>` references (ADR-0028) remain supported.
 */
export const TENANT_SECRET_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
/** Largest secret value, in UTF-8 bytes. */
export const TENANT_SECRET_MAX_BYTES = 16 * 1024;
/** Every secret reference a tenant may store on a record. */
export const SECRET_REFERENCE = /^(env|vault):[A-Z][A-Z0-9_]{2,63}$/;
