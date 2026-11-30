import { contractPreflight } from '@aicos/backend-native';

/** Shared helpers for self-contained JSON documents (contracts are never fetched from elsewhere). */
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** An own property only: `toString`, `constructor` and `__proto__` are ordinary names here. */
export const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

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

/** Follows a local JSON pointer (`#/a/b`); undefined when it does not resolve. */
export function pointer(doc: unknown, ref: string): unknown {
  if (ref === '#') return doc;
  if (!ref.startsWith('#/')) return undefined;
  let cur: unknown = doc;
  for (const raw of ref.slice(2).split('/')) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      return undefined; // malformed percent-encoding resolves to nothing
    }
    const part = decoded.replace(/~1/g, '/').replace(/~0/g, '~');
    if (Array.isArray(cur)) cur = /^\d+$/.test(part) ? cur[Number(part)] : undefined;
    else if (isObj(cur))
      cur = Object.prototype.hasOwnProperty.call(cur, part) ? cur[part] : undefined;
    else return undefined;
  }
  return cur;
}

/** Resolves a `{ $ref }` node (transitively) within its own document; cycles resolve to undefined. */
export function resolveLocal(doc: unknown, node: unknown, seen = new Set<string>()): unknown {
  if (!isObj(node) || typeof node.$ref !== 'string') return node;
  const ref = node.$ref;
  if (seen.has(ref)) return undefined;
  seen.add(ref);
  return resolveLocal(doc, pointer(doc, ref), seen);
}
