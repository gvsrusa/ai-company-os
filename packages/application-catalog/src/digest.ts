import { createHash } from 'node:crypto';

/**
 * Canonical JSON: object keys sorted recursively, no insignificant whitespace. Two documents
 * with the same meaning but different key order or formatting produce the same bytes.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    const s = JSON.stringify(value);
    if (s === undefined) throw new TypeError('value is not JSON-serializable');
    return s;
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
    .join(',')}}`;
}

/** Content address of a contract snapshot (PRD §21 "contract versions must be content-addressed"). */
export function contractDigest(contract: unknown): string {
  return `sha256:${createHash('sha256').update(canonicalJson(contract)).digest('hex')}`;
}
