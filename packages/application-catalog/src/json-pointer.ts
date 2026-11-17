/** Shared helpers for self-contained JSON documents (contracts are never fetched from elsewhere). */
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
/** An own property only: `toString`, `constructor` and `__proto__` are ordinary names here. */
export const own = (o: Obj, k: string): unknown => (Object.hasOwn(o, k) ? o[k] : undefined);

/** Most values an `enum` or `required` list may hold; larger lists are refused at validation. */
export const MAX_SCHEMA_LIST = 5000;
/** Paths of `enum`/`required` lists longer than the limit (iterative walk). */
export function oversizedLists(doc: unknown, limit = MAX_SCHEMA_LIST): string[] {
  const out: string[] = [];
  const stack: [unknown, string][] = [[doc, '#']];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [node, path] = top;
    if (typeof node !== 'object' || node === null) continue;
    if (Array.isArray(node)) node.forEach((v, i) => stack.push([v, `${path}/${i}`]));
    else
      for (const [k, v] of Object.entries(node)) {
        if ((k === 'enum' || k === 'required') && Array.isArray(v) && v.length > limit)
          out.push(`${path}/${k}`);
        stack.push([v, `${path}/${k}`]);
      }
  }
  return out;
}
const listErrors = (paths: string[]) =>
  paths
    .slice(0, 10)
    .map(
      (p) => `${p}: lists more than ${MAX_SCHEMA_LIST} values (the limit for enum and required)`,
    );
/** Shared pre-walk checks for every protocol: bounded nesting, then bounded lists. */
export function sizeErrors(doc: unknown): string[] {
  if (exceedsNesting(doc)) return [`contract is nested deeper than ${MAX_NESTING} levels`];
  return listErrors(oversizedLists(doc));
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

/** Reference keywords that would make a resolver load another document. */
const REF_KEYS = ['$ref', '$dynamicRef', '$recursiveRef'];

/** Collects every non-local reference. Snapshots must be self-contained (no network/file fetches). */
export function externalRefs(node: unknown, path = '#', out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((v, i) => externalRefs(v, `${path}/${i}`, out));
  else if (isObj(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (REF_KEYS.includes(k) && typeof v === 'string' && !v.startsWith('#'))
        out.push(`${path}: ${v}`);
      else externalRefs(v, `${path}/${k}`, out);
    }
  }
  return out;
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

/** Every local `$ref` that does not point at anything in the document. */
export function danglingRefs(doc: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown, path: string) => {
    if (Array.isArray(node)) node.forEach((v, i) => walk(v, `${path}/${i}`));
    else if (isObj(node))
      for (const [k, v] of Object.entries(node)) {
        if (k === '$ref' && typeof v === 'string') {
          if (v.startsWith('#') && pointer(doc, v) === undefined) out.push(`${path}: ${v}`);
        } else walk(v, `${path}/${k}`);
      }
  };
  walk(doc, '#');
  return out;
}
