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

/** Removes any occurrence of known secret values from text before it is stored or shown. */
export function redact(text: string, secrets: readonly string[]): string {
  return secrets.filter((s) => s.length >= 8).reduce((t, s) => t.split(s).join('[REDACTED]'), text);
}
