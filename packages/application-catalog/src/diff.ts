import {
  Analysis,
  capFindings,
  depthExceeded,
  MAX_SCHEMA_DEPTH,
  sameChangeAs,
  sameResolved,
  valuesNotIn,
} from './analysis.js';
import { isObj, own, resolveLocal, type Obj } from './json-pointer.js';

/**
 * Conservative structural compatibility check between two OpenAPI 3.x contracts (LIF-006,
 * SAD §13.3). It flags changes that are known to break existing consumers, and reports
 * `unknown` where it cannot decide. It never claims semantic compatibility: "compatible" means
 * "no known breaking structural change found by these rules".
 */
export type Compatibility = 'compatible' | 'potentially_breaking' | 'breaking' | 'unknown';

export interface Finding {
  severity: 'breaking' | 'potentially_breaking' | 'unknown' | 'info';
  rule: string;
  location: string;
  message: string;
}

export interface DiffResult {
  compatibility: Compatibility;
  findings: Finding[];
  rulesVersion: string;
}

export const DIFF_RULES_VERSION = 'aicos-openapi-diff@1';
type Ctx = { an: Analysis };
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

/** Local references only; external refs are rejected at publish time. */
const resolve = (doc: Obj, node: unknown): unknown => resolveLocal(doc, node);

function operations(doc: Obj): Map<string, Obj> {
  const out = new Map<string, Obj>();
  const paths = isObj(doc.paths) ? doc.paths : {};
  for (const [path, item] of Object.entries(paths)) {
    if (!isObj(item)) continue;
    for (const m of METHODS)
      if (isObj(item[m]))
        out.set(`${m.toUpperCase()} ${path}`, { ...(item[m] as Obj), __params: item.parameters });
  }
  return out;
}

function typeOf(schema: Obj): string | undefined {
  const t = own(schema, 'type');
  return typeof t === 'string' ? t : Array.isArray(t) ? [...t].sort().join('|') : undefined;
}

const COMPLEX = [
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'discriminator',
  'additionalProperties',
  'patternProperties',
];

/** Composed constructs that differ (references expanded on both sides) are `unknown`. */
function complexChanged(c: Ctx, docs: [Obj, Obj], base: Obj, cand: Obj): boolean | null {
  if (!COMPLEX.some((k) => Object.hasOwn(base, k) || Object.hasOwn(cand, k))) return null;
  return !sameResolved(docs, base, cand, c.an);
}

/** Resolves both sides and decides whether to compare them (budget, depth, already compared). */
function enter(
  c: Ctx,
  mode: string,
  docs: [Obj, Obj],
  a: unknown,
  b: unknown,
  loc: string,
  out: Finding[],
  depth: number,
): { base: unknown; cand: unknown; key: string } | null {
  if (!c.an.step()) return null;
  if (depth > MAX_SCHEMA_DEPTH) {
    out.push(depthExceeded(loc));
    return null;
  }
  const base = resolve(docs[0], a);
  const cand = resolve(docs[1], b);
  const v = c.an.visit(mode, base, cand);
  if (v.state === 'pending') return null; // a cycle: this pair is being compared above
  if (v.state === 'done') {
    // Already compared at another location: its outcome applies here too.
    const f = sameChangeAs(v, loc);
    if (f) out.push(f);
    return null;
  }
  return { base, cand, key: v.key };
}
const propsOf = (s: Obj): Obj => {
  const p = own(s, 'properties');
  return isObj(p) ? p : {};
};
const requiredOf = (s: Obj): unknown[] => {
  const r = own(s, 'required');
  return Array.isArray(r) ? r : [];
};
const enumOf = (s: Obj): unknown[] | undefined => {
  const e = own(s, 'enum');
  return Array.isArray(e) ? e : undefined;
};

/**
 * Compares a schema the provider SENDS (response). Consumers break when fields they read
 * disappear or change type, or when enums gain values they may not handle.
 */
function compareResponseSchema(
  c: Ctx,
  doc: [Obj, Obj],
  a: unknown,
  b: unknown,
  loc: string,
  out: Finding[],
  depth = 0,
): void {
  if (a === undefined) return;
  const e = enter(c, 'response', doc, a, b, loc, out, depth);
  if (!e) return;
  const start = out.length;
  responseBody(c, doc, e.base, e.cand, loc, out, depth);
  c.an.done(e.key, out.slice(start), loc);
}
function responseBody(
  c: Ctx,
  doc: [Obj, Obj],
  base: unknown,
  cand: unknown,
  loc: string,
  out: Finding[],
  depth: number,
): void {
  if (!isObj(base)) return;
  if (!isObj(cand)) {
    out.push({
      severity: 'breaking',
      rule: 'response-schema-removed',
      location: loc,
      message: 'Response schema was removed or cannot be resolved.',
    });
    return;
  }
  const complex = complexChanged(c, doc, base, cand);
  if (complex !== null) {
    if (complex)
      out.push({
        severity: 'unknown',
        rule: 'complex-schema-changed',
        location: loc,
        message:
          'A composed schema (oneOf/anyOf/allOf/additionalProperties) changed; compatibility cannot be decided automatically.',
      });
    return;
  }
  const tb = typeOf(base);
  const tc = typeOf(cand);
  if (tb && tc && tb !== tc)
    out.push({
      severity: 'breaking',
      rule: 'response-type-changed',
      location: loc,
      message: `Type changed from ${tb} to ${tc}.`,
    });
  const be = enumOf(base);
  const ce = enumOf(cand);
  if (be && ce) {
    c.an.collection(be.length + ce.length);
    const added = valuesNotIn(be, ce);
    if (added.length)
      out.push({
        severity: 'potentially_breaking',
        rule: 'response-enum-widened',
        location: loc,
        message: `New enum values ${JSON.stringify(added)} may not be handled by consumers.`,
      });
  }
  const bp = propsOf(base);
  const cp = propsOf(cand);
  c.an.collection(Object.keys(bp).length + Object.keys(cp).length);
  for (const name of Object.keys(bp)) {
    if (!Object.hasOwn(cp, name)) {
      out.push({
        severity: 'breaking',
        rule: 'response-property-removed',
        location: `${loc}.${name}`,
        message: `Response property "${name}" was removed.`,
      });
      continue;
    }
    compareResponseSchema(c, doc, bp[name], cp[name], `${loc}.${name}`, out, depth + 1);
  }
  const creq = new Set(requiredOf(cand));
  const breq = new Set(requiredOf(base));
  c.an.collection(breq.size + creq.size);
  for (const r of breq) {
    if (typeof r !== 'string' || creq.has(r)) continue;
    // Removed properties are reported above; a required name without a schema is a guarantee too.
    if (Object.hasOwn(cp, r) || !Object.hasOwn(bp, r))
      out.push({
        severity: 'breaking',
        rule: 'response-property-optional',
        location: `${loc}.${r}`,
        message: `Response property "${r}" is no longer guaranteed to be present.`,
      });
  }
  if (tb === 'array' && isObj(own(base, 'items')))
    compareResponseSchema(
      c,
      doc,
      own(base, 'items'),
      own(cand, 'items'),
      `${loc}[]`,
      out,
      depth + 1,
    );
}

/** Compares a schema the provider RECEIVES (request). Consumers break when new things become required or types narrow. */
function compareRequestSchema(
  c: Ctx,
  doc: [Obj, Obj],
  a: unknown,
  b: unknown,
  loc: string,
  out: Finding[],
  depth = 0,
): void {
  if (b === undefined) return;
  const e = enter(c, 'request', doc, a, b, loc, out, depth);
  if (!e) return;
  const start = out.length;
  requestBody(c, doc, e.base, e.cand, loc, out, depth);
  c.an.done(e.key, out.slice(start), loc);
}
function requestBody(
  c: Ctx,
  doc: [Obj, Obj],
  base: unknown,
  cand: unknown,
  loc: string,
  out: Finding[],
  depth: number,
): void {
  if (!isObj(cand)) return;
  if (!isObj(base)) {
    if (requiredOf(cand).length)
      out.push({
        severity: 'breaking',
        rule: 'request-body-required-added',
        location: loc,
        message: 'A request body with required fields was added.',
      });
    return;
  }
  const complex = complexChanged(c, doc, base, cand);
  if (complex !== null) {
    if (complex)
      out.push({
        severity: 'unknown',
        rule: 'complex-schema-changed',
        location: loc,
        message:
          'A composed request schema changed; compatibility cannot be decided automatically.',
      });
    return;
  }
  const tb = typeOf(base);
  const tc = typeOf(cand);
  if (tb && tc && tb !== tc)
    out.push({
      severity: 'breaking',
      rule: 'request-type-changed',
      location: loc,
      message: `Type changed from ${tb} to ${tc}.`,
    });
  const be = enumOf(base);
  const ce = enumOf(cand);
  if (be && ce) {
    c.an.collection(be.length + ce.length);
    const removed = valuesNotIn(ce, be);
    if (removed.length)
      out.push({
        severity: 'breaking',
        rule: 'request-enum-narrowed',
        location: loc,
        message: `Accepted values ${JSON.stringify(removed)} were removed.`,
      });
  }
  const breq = new Set(requiredOf(base));
  const creqList = requiredOf(cand);
  c.an.collection(breq.size + creqList.length);
  for (const r of creqList) {
    if (!breq.has(r))
      out.push({
        severity: 'breaking',
        rule: 'request-property-required',
        location: `${loc}.${String(r)}`,
        message: `Request property "${String(r)}" is now required.`,
      });
  }
  const bp = propsOf(base);
  const cp = propsOf(cand);
  c.an.collection(Object.keys(bp).length + Object.keys(cp).length);
  for (const name of Object.keys(cp))
    if (Object.hasOwn(bp, name))
      compareRequestSchema(c, doc, bp[name], cp[name], `${loc}.${name}`, out, depth + 1);
}

function params(doc: Obj, op: Obj): Map<string, Obj> {
  const out = new Map<string, Obj>();
  for (const list of [op.__params, op.parameters]) {
    if (!Array.isArray(list)) continue;
    for (const p of list) {
      const r = resolve(doc, p);
      if (isObj(r) && typeof r.name === 'string' && typeof r.in === 'string')
        out.set(`${r.in}:${r.name}`, r);
    }
  }
  return out;
}

const jsonSchemaOf = (doc: Obj, holder: unknown): unknown => {
  const h = resolve(doc, holder);
  if (!isObj(h) || !isObj(h.content)) return undefined;
  const media = own(h.content, 'application/json') ?? Object.values(h.content)[0];
  return isObj(media) ? own(media, 'schema') : undefined;
};

export function diffContracts(baseline: unknown, candidate: unknown): DiffResult {
  const findings: Finding[] = [];
  if (!isObj(baseline) || !isObj(candidate)) {
    return {
      compatibility: 'unknown',
      findings: [
        {
          severity: 'unknown',
          rule: 'not-analysable',
          location: '#',
          message: 'One of the documents is not an object.',
        },
      ],
      rulesVersion: DIFF_RULES_VERSION,
    };
  }
  const docs: [Obj, Obj] = [baseline, candidate];
  const c: Ctx = { an: new Analysis() };
  const bo = operations(baseline);
  const co = operations(candidate);
  for (const [key, bop] of bo) {
    const cop = co.get(key);
    if (!cop) {
      findings.push({
        severity: 'breaking',
        rule: 'operation-removed',
        location: key,
        message: `Operation ${key} was removed.`,
      });
      continue;
    }
    // Findings are located per operation, so shared schemas are compared for each one.
    c.an.scope();
    // Parameters
    const bpar = params(baseline, bop);
    const cpar = params(candidate, cop);
    for (const [k, cp] of cpar) {
      const bp = bpar.get(k);
      if (!bp && cp.required === true)
        findings.push({
          severity: 'breaking',
          rule: 'parameter-required-added',
          location: `${key} ${k}`,
          message: `New required parameter ${k}.`,
        });
      if (bp && bp.required !== true && cp.required === true)
        findings.push({
          severity: 'breaking',
          rule: 'parameter-now-required',
          location: `${key} ${k}`,
          message: `Parameter ${k} became required.`,
        });
      if (bp)
        compareRequestSchema(
          c,
          docs,
          own(bp, 'schema'),
          own(cp, 'schema'),
          `${key} ${k}`,
          findings,
        );
    }
    for (const k of bpar.keys())
      if (!cpar.has(k) && k.startsWith('path:'))
        findings.push({
          severity: 'breaking',
          rule: 'path-parameter-removed',
          location: `${key} ${k}`,
          message: `Path parameter ${k} was removed.`,
        });
    // Request body
    compareRequestSchema(
      c,
      docs,
      jsonSchemaOf(baseline, bop.requestBody),
      jsonSchemaOf(candidate, cop.requestBody),
      `${key} body`,
      findings,
    );
    // Responses
    const br = isObj(bop.responses) ? bop.responses : {};
    const cr = isObj(cop.responses) ? cop.responses : {};
    for (const [status, bres] of Object.entries(br)) {
      if (!Object.hasOwn(cr, status)) {
        if (/^2/.test(status))
          findings.push({
            severity: 'breaking',
            rule: 'success-response-removed',
            location: `${key} ${status}`,
            message: `Success response ${status} was removed.`,
          });
        continue;
      }
      compareResponseSchema(
        c,
        docs,
        jsonSchemaOf(baseline, bres),
        jsonSchemaOf(candidate, cr[status]),
        `${key} ${status}`,
        findings,
      );
    }
  }
  for (const key of co.keys())
    if (!bo.has(key))
      findings.push({
        severity: 'info',
        rule: 'operation-added',
        location: key,
        message: `Operation ${key} was added.`,
      });
  c.an.limits(findings);

  const has = (s: Finding['severity']) => findings.some((f) => f.severity === s);
  const compatibility: Compatibility = has('breaking')
    ? 'breaking'
    : has('unknown')
      ? 'unknown'
      : has('potentially_breaking')
        ? 'potentially_breaking'
        : 'compatible';
  return { compatibility, findings: capFindings(findings), rulesVersion: DIFF_RULES_VERSION };
}
