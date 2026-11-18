/** SAD §7 tenant slug rule; reused for company/project slugs for consistent, URL-safe identifiers. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,62}$/;

export function isValidSlug(value: string): boolean {
  return SLUG_PATTERN.test(value);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}
