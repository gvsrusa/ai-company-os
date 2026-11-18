/**
 * Secret references (SEC-003). Records store only a reference, never the value; the value is
 * resolved just in time in the process that needs it and is never persisted in plaintext,
 * logged or sent to a model. Two providers:
 *
 * - `env:NAME`: a variable of the resolving process (ADR-0028), resolved here synchronously;
 * - `vault:NAME`: a company's encrypted secret in the tenant secret store (ADR-0047), resolved
 *   asynchronously by `resolveTenantSecret` in `vault.ts` through the caller's RLS context.
 */
export class SecretUnavailable extends Error {}

const REF = /^env:([A-Z][A-Z0-9_]{2,63})$/;
const VAULT_REF = /^vault:([A-Z][A-Z0-9_]{2,63})$/;

/** The secret name of a `vault:NAME` reference; null for any other reference. */
export function vaultSecretName(ref: string): string | null {
  return VAULT_REF.exec(ref)?.[1] ?? null;
}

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
 * A `vault:NAME` reference is always scoped: it names a secret of the using record's own company
 * and is looked up under the caller's tenant RLS context (ADR-0047).
 */
export function tenantMayUse(
  ref: string,
  tenantId: string,
  src: Record<string, string | undefined> = process.env,
): boolean {
  if (VAULT_REF.test(ref)) return true;
  const m = REF.exec(ref);
  if (!m?.[1]) return false;
  if (m[1].startsWith(tenantSecretPrefix(tenantId))) return true;
  return (src.SHARED_SECRET_REFS ?? '')
    .split(',')
    .map((r) => r.trim())
    .includes(ref);
}

/**
 * resolveSecret for a tenant-chosen `env:` reference; refuses references outside the tenant's
 * namespace. A `vault:` reference is refused here: it needs the secret store (`resolveTenantSecret`)
 * and is never available to a private worker pool, which resolves only its own environment.
 */
export function resolveTenantEnvSecret(
  ref: string,
  tenantId: string,
  src: Record<string, string | undefined> = process.env,
): string {
  if (VAULT_REF.test(ref))
    throw new SecretUnavailable(
      `${ref} is a secret store reference, which is not available to this process`,
    );
  if (!tenantMayUse(ref, tenantId, src))
    throw new SecretUnavailable('this secret reference is not permitted for the organization');
  return resolveSecret(ref, src);
}

/** Removes any occurrence of known secret values from text before it is stored or shown. */
export function redact(text: string, secrets: readonly string[]): string {
  return secrets.filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('[REDACTED]'), text);
}
