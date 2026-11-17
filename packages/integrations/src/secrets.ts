/**
 * Secret references (SEC-003). Records store only a reference such as `env:GITHUB_TOKEN`; the
 * value is resolved just in time in the process that needs it and is never persisted, logged or
 * sent to a model. `env:` is the local reference provider; a vault provider plugs in here.
 */
export class SecretUnavailable extends Error {}

const REF = /^env:([A-Z][A-Z0-9_]{2,63})$/;

export function resolveSecret(
  ref: string,
  source: Record<string, string | undefined> = process.env,
): string {
  const m = REF.exec(ref);
  if (!m?.[1]) throw new SecretUnavailable('unsupported secret reference');
  const v = source[m[1]];
  if (!v) throw new SecretUnavailable(`secret ${m[1]} is not available to this process`);
  return v;
}

/** The env-name prefix reserved for one tenant's secrets: `T_<tenant id without dashes>_`. */
export const tenantSecretPrefix = (tenantId: string): string =>
  `T_${tenantId.replace(/-/g, '').toUpperCase()}_`;

/**
 * Whether a tenant may use a secret reference. Tenants choose references in request bodies, so
 * they may only name their own namespace (`env:T_<tenant>_…`) or a reference the operator lists
 * in `SHARED_SECRET_REFS` of the process that holds the secrets (single-organization installs).
 * Anything else would let one tenant borrow the platform's or another tenant's credentials.
 */
export function tenantMayUse(
  ref: string,
  tenantId: string,
  src: Record<string, string | undefined> = process.env,
): boolean {
  const m = REF.exec(ref);
  if (!m?.[1]) return false;
  if (m[1].startsWith(tenantSecretPrefix(tenantId))) return true;
  return (src.SHARED_SECRET_REFS ?? '')
    .split(',')
    .map((r) => r.trim())
    .includes(ref);
}

/** resolveSecret for a tenant-chosen reference; refuses references outside the tenant's namespace. */
export function resolveTenantSecret(
  ref: string,
  tenantId: string,
  src: Record<string, string | undefined> = process.env,
): string {
  if (!tenantMayUse(ref, tenantId, src))
    throw new SecretUnavailable('this secret reference is not permitted for the organization');
  return resolveSecret(ref, src);
}

/** Removes any occurrence of known secret values from text before it is stored or shown. */
export function redact(text: string, secrets: readonly string[]): string {
  return secrets.filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('[REDACTED]'), text);
}
