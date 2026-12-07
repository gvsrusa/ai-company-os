import { createHash } from 'node:crypto';

/**
 * The opaque, stable key a person's device appearance is stored under (Cowork slice 24): a
 * domain-separated digest of the authenticated subject, so the browser never stores the raw
 * identity provider id, a name or an email, and two accounts never share a key.
 */
export function appearanceKeyFor(sub: string): string {
  return createHash('sha256')
    .update(`aicos:device-appearance:v1:${sub}`)
    .digest('base64url')
    .slice(0, 32);
}
