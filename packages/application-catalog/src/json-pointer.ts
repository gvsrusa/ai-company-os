/** Shared helpers for self-contained JSON documents (contracts are never fetched from elsewhere). */
export type Obj = Record<string, unknown>;
export const isObj = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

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
    const part = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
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
