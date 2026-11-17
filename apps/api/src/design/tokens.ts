import { createHash } from 'node:crypto';
import { flattenDesignTokens } from '@aicos/contracts';
import type { CssToken } from './renderer.js';

/**
 * Stored token trees are validated again at render time (defence in depth against rows that were
 * written before a grammar change or outside the API): only grammar-checked custom properties
 * ever reach the renderer.
 */
export function cssTokens(tree: unknown): CssToken[] {
  const { tokens, errors } = flattenDesignTokens(tree);
  if (errors.length)
    throw new Error(`stored design tokens are invalid: ${errors.map((e) => e.path).join(', ')}`);
  return tokens.map((t) => ({ name: t.name, value: t.css }));
}

/** Key-sorted JSON so the digest does not depend on property order. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}

export const designSystemDigest = (tokens: unknown, components: unknown): string =>
  `sha256:${createHash('sha256').update(canonical({ tokens, components })).digest('hex')}`;
