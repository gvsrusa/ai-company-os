import { contractPreflight } from '@aicos/backend-native';

/** Shared helpers for self-contained JSON documents (contracts are never fetched from elsewhere). */
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** Guard the JS serialization boundary first, including deeply nested direct callers. */
export function preflight(doc: unknown, checkDangling: boolean): string[] {
  if (exceedsNesting(doc)) return [`contract is nested deeper than ${MAX_NESTING} levels`];
  return contractPreflight(JSON.stringify(doc), checkDangling);
}

/** Deepest nesting of objects/arrays a contract may have; checked before any recursive walk. */
export const MAX_NESTING = 64;
/** Iterative depth check, so a hostile document cannot overflow the stack while being measured. */
export function exceedsNesting(doc: unknown, limit = MAX_NESTING): boolean {
  const stack: [unknown, number][] = [[doc, 0]];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [node, depth] = top;
    if (typeof node !== 'object' || node === null) continue;
    if (depth >= limit) return true;
    for (const v of Array.isArray(node) ? node : Object.values(node)) stack.push([v, depth + 1]);
  }
  return false;
}
