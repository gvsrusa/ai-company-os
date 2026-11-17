import { diffContracts, type Compatibility, type DiffResult, type Finding } from './diff.js';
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
import { eventOperations, type EventOperation, type InterfaceProtocol } from './protocols.js';

/**
 * Conservative compatibility rules for event payload schemas (LIF-011, ADR-0044), from the
 * consumer's perspective. For what a provider SENDS (AsyncAPI `send`, a JSON Schema event):
 * - removing a field consumers read, changing its type, or no longer guaranteeing it: breaking;
 * - a new field, even a required one the producer must now send: compatible for consumers;
 * - an enum (or const) gaining values, or a new message on a channel: potentially breaking;
 * - a composed or otherwise unknown construct that changed: unknown.
 * For what a provider RECEIVES (AsyncAPI `receive`), consumers are the senders: a newly required
 * field, a narrowed enum or a changed type breaks them. "compatible" only ever means "no known
 * breaking structural change found by these rules".
 */
export const EVENT_DIFF_RULES_VERSION = 'aicos-event-diff@1';

const typeOf = (s: Obj): string | undefined => {
  const t = own(s, 'type');
  return typeof t === 'string' ? t : Array.isArray(t) ? [...t].sort().join('|') : undefined;
};
/** Keywords whose effect these rules do not model. */
const UNMODELLED = [
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'if',
  'then',
  'else',
  'dependentSchemas',
  'dependentRequired',
  'patternProperties',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'prefixItems',
  'contains',
  '$dynamicRef',
  '$recursiveRef',
  'discriminator',
];
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** `enum` and `const` both restrict the allowed values; undefined means unrestricted. */
const allowed = (s: Obj): unknown[] | undefined =>
  Array.isArray(own(s, 'enum'))
    ? (own(s, 'enum') as unknown[])
    : Object.hasOwn(s, 'const')
      ? [s.const]
      : undefined;
const props = (s: Obj): Obj => {
  const p = own(s, 'properties');
  return isObj(p) ? p : {};
};
const req = (s: Obj): unknown[] => {
  const r = own(s, 'required');
  return Array.isArray(r) ? r : [];
};
type Ctx = { docs: [Obj, Obj]; an: Analysis; out: Finding[] };

function unmodelled(c: Ctx, base: unknown, cand: unknown, loc: string): boolean {
  if (typeof base === 'boolean' || typeof cand === 'boolean') {
    if (!same(base, cand))
      c.out.push({
        severity: 'unknown',
        rule: 'event-boolean-schema-changed',
        location: loc,
        message: 'A boolean schema changed; compatibility cannot be decided automatically.',
      });
    return true;
  }
  if (!isObj(base) || !isObj(cand)) return false;
  const composed = UNMODELLED.some((k) => Object.hasOwn(base, k) || Object.hasOwn(cand, k));
  const extra = !sameResolved(
    c.docs,
    own(base, 'additionalProperties'),
    own(cand, 'additionalProperties'),
    c.an,
  );
  if (composed || extra) {
    // References are expanded on both sides: a changed `$ref` target is a change.
    if (!sameResolved(c.docs, base, cand, c.an))
      c.out.push({
        severity: 'unknown',
        rule: 'event-composed-schema-changed',
        location: loc,
        message:
          'A composed or unmodelled schema construct (oneOf/anyOf/allOf/if/additionalProperties/…) changed; compatibility cannot be decided automatically.',
      });
    return true;
  }
  return false;
}

/** Resolves both sides and decides whether to compare them (budget, depth, already compared). */
function enter(
  c: Ctx,
  mode: string,
  a: unknown,
  b: unknown,
  loc: string,
  depth: number,
): { base: unknown; cand: unknown; key: string } | null {
  if (!c.an.step()) return null;
  if (depth > MAX_SCHEMA_DEPTH) {
    c.out.push(depthExceeded(loc));
    return null;
  }
  const base = resolveLocal(c.docs[0], a);
  const cand = resolveLocal(c.docs[1], b);
  const v = c.an.visit(mode, base, cand);
  if (v.state === 'pending') return null; // a cycle: this pair is being compared above
  if (v.state === 'done') {
    // Already compared at another location: its outcome applies here too.
    const f = sameChangeAs(v, loc);
    if (f) c.out.push(f);
    return null;
  }
  return { base, cand, key: v.key };
}

/** A payload the provider SENDS: consumers read it. */
function compareRead(c: Ctx, a: unknown, b: unknown, loc: string, depth = 0): void {
  if (a === undefined) return;
  const e = enter(c, 'read', a, b, loc, depth);
  if (!e) return;
  const start = c.out.length;
  readBody(c, e.base, e.cand, loc, depth);
  c.an.done(e.key, c.out.slice(start), loc);
}
function readBody(c: Ctx, base: unknown, cand: unknown, loc: string, depth: number): void {
  if (base === undefined) return;
  if (cand === undefined) {
    c.out.push({
      severity: 'breaking',
      rule: 'event-payload-removed',
      location: loc,
      message: 'The payload schema was removed or cannot be resolved.',
    });
    return;
  }
  if (unmodelled(c, base, cand, loc) || !isObj(base) || !isObj(cand)) return;
  const tb = typeOf(base);
  const tc = typeOf(cand);
  if (tb && tc && tb !== tc)
    c.out.push({
      severity: 'breaking',
      rule: 'event-field-type-changed',
      location: loc,
      message: `Type changed from ${tb} to ${tc}.`,
    });
  else if (tb && !tc)
    c.out.push({
      severity: 'potentially_breaking',
      rule: 'event-type-unconstrained',
      location: loc,
      message: `The value is no longer guaranteed to be ${tb}.`,
    });
  const ba = allowed(base);
  const ca = allowed(cand);
  if (ba && !ca)
    c.out.push({
      severity: 'potentially_breaking',
      rule: 'event-enum-widened',
      location: loc,
      message:
        'The allowed values are no longer restricted; consumers may receive values they do not handle.',
    });
  else if (ba && ca) {
    c.an.collection(ba.length + ca.length);
    const added = valuesNotIn(ba, ca);
    if (added.length)
      c.out.push({
        severity: 'potentially_breaking',
        rule: 'event-enum-widened',
        location: loc,
        message: `New values ${JSON.stringify(added)} may not be handled by consumers.`,
      });
  }
  const bp = props(base);
  const cp = props(cand);
  c.an.collection(Object.keys(bp).length + Object.keys(cp).length);
  const breq = new Set(req(base));
  const creq = new Set(req(cand));
  c.an.collection(breq.size + creq.size);
  for (const name of Object.keys(bp)) {
    if (!Object.hasOwn(cp, name)) {
      c.out.push({
        severity: 'breaking',
        rule: 'event-field-removed',
        location: `${loc}.${name}`,
        message: `Field "${name}" is no longer sent.`,
      });
      continue;
    }
    if (breq.has(name) && !creq.has(name))
      c.out.push({
        severity: 'breaking',
        rule: 'event-field-optional',
        location: `${loc}.${name}`,
        message: `Field "${name}" is no longer guaranteed to be present.`,
      });
    compareRead(c, bp[name], cp[name], `${loc}.${name}`, depth + 1);
  }
  // A required name without a property schema is still a guarantee consumers may rely on.
  for (const r of breq)
    if (typeof r === 'string' && !Object.hasOwn(bp, r) && !creq.has(r))
      c.out.push({
        severity: 'breaking',
        rule: 'event-field-optional',
        location: `${loc}.${r}`,
        message: `Field "${r}" is no longer guaranteed to be present.`,
      });
  for (const name of Object.keys(cp))
    if (!Object.hasOwn(bp, name))
      c.out.push({
        severity: 'info',
        rule: creq.has(name) ? 'event-required-field-added' : 'event-field-added',
        location: `${loc}.${name}`,
        message: creq.has(name)
          ? `New required field "${name}": the producer must send it; consumers may ignore it.`
          : `New optional field "${name}".`,
      });
  const bi = own(base, 'items');
  const ci = own(cand, 'items');
  if ((tb === 'array' || tc === 'array') && (bi !== undefined || ci !== undefined))
    compareRead(c, bi, ci, `${loc}[]`, depth + 1);
}

/** A payload the provider RECEIVES: consumers write it. */
function compareWrite(c: Ctx, a: unknown, b: unknown, loc: string, depth = 0): void {
  if (b === undefined) return;
  const e = enter(c, 'write', a, b, loc, depth);
  if (!e) return;
  const start = c.out.length;
  writeBody(c, e.base, e.cand, loc, depth);
  c.an.done(e.key, c.out.slice(start), loc);
}
function writeBody(c: Ctx, base: unknown, cand: unknown, loc: string, depth: number): void {
  if (cand === undefined) return;
  if (base === undefined) {
    if (isObj(cand) && req(cand).length)
      c.out.push({
        severity: 'breaking',
        rule: 'event-payload-required-added',
        location: loc,
        message: 'A payload with required fields was added.',
      });
    return;
  }
  if (unmodelled(c, base, cand, loc) || !isObj(base) || !isObj(cand)) return;
  const tb = typeOf(base);
  const tc = typeOf(cand);
  if (tc && tb !== tc)
    c.out.push({
      severity: 'breaking',
      rule: 'event-field-type-changed',
      location: loc,
      message: `Type changed from ${tb ?? 'any'} to ${tc}.`,
    });
  const ba = allowed(base);
  const ca = allowed(cand);
  if (ca) {
    c.an.collection(ca.length + (ba?.length ?? 0));
    const removed = ba ? valuesNotIn(ca, ba) : null;
    if (removed === null || removed.length)
      c.out.push({
        severity: 'breaking',
        rule: 'event-enum-narrowed',
        location: loc,
        message: removed
          ? `Accepted values ${JSON.stringify(removed)} were removed.`
          : 'The accepted values are now restricted.',
      });
  }
  const breq = new Set(req(base));
  const creqList = req(cand);
  c.an.collection(breq.size + creqList.length);
  for (const r of creqList)
    if (!breq.has(r))
      c.out.push({
        severity: 'breaking',
        rule: 'event-field-required',
        location: `${loc}.${String(r)}`,
        message: `Field "${String(r)}" must now be sent.`,
      });
  const bp = props(base);
  const cp = props(cand);
  c.an.collection(Object.keys(bp).length + Object.keys(cp).length);
  for (const name of Object.keys(cp))
    if (Object.hasOwn(bp, name)) compareWrite(c, bp[name], cp[name], `${loc}.${name}`, depth + 1);
  const ci = own(cand, 'items');
  if (tc === 'array' && ci !== undefined)
    compareWrite(c, own(base, 'items'), ci, `${loc}[]`, depth + 1);
}

const verdict = (findings: Finding[]): Compatibility => {
  const has = (s: Finding['severity']) => findings.some((f) => f.severity === s);
  return has('breaking')
    ? 'breaking'
    : has('unknown')
      ? 'unknown'
      : has('potentially_breaking')
        ? 'potentially_breaking'
        : 'compatible';
};
const notAnalysable = (rulesVersion: string): DiffResult => ({
  compatibility: 'unknown',
  findings: [
    {
      severity: 'unknown',
      rule: 'not-analysable',
      location: '#',
      message: 'One of the documents is not an object.',
    },
  ],
  rulesVersion,
});

function diffOperations(docs: [Obj, Obj], bo: EventOperation[], co: EventOperation[]): Finding[] {
  const findings: Finding[] = [];
  const c: Ctx = { docs, an: new Analysis(), out: findings };
  const cmap = new Map(co.map((o) => [o.key, o]));
  for (const b of bo) {
    const cop = cmap.get(b.key);
    if (!cop) {
      findings.push({
        severity: 'breaking',
        rule: 'operation-removed',
        location: b.key,
        message: `Operation ${b.key} was removed.`,
      });
      continue;
    }
    const sends = b.action === 'SEND';
    const cm = new Map(cop.messages.map((m) => [m.name, m]));
    for (const m of b.messages) {
      const loc = `${b.key} ${m.name}`;
      const n = cm.get(m.name);
      if (!n) {
        findings.push({
          severity: 'breaking',
          rule: 'event-message-removed',
          location: loc,
          message: sends
            ? `Message ${m.name} is no longer sent on ${b.channel}.`
            : `Message ${m.name} is no longer accepted on ${b.channel}.`,
        });
        continue;
      }
      c.an.scope();
      if (sends) compareRead(c, m.payload, n.payload, loc);
      else compareWrite(c, m.payload, n.payload, loc);
    }
    for (const n of cop.messages)
      if (!b.messages.some((m) => m.name === n.name))
        findings.push(
          sends
            ? {
                severity: 'potentially_breaking',
                rule: 'event-message-added',
                location: `${b.key} ${n.name}`,
                message: `New message ${n.name} on ${b.channel} may not be handled by consumers.`,
              }
            : {
                severity: 'info',
                rule: 'event-message-added',
                location: `${b.key} ${n.name}`,
                message: `Message ${n.name} is now also accepted on ${b.channel}.`,
              },
        );
  }
  for (const o of co)
    if (!bo.some((b) => b.key === o.key))
      findings.push({
        severity: 'info',
        rule: 'operation-added',
        location: o.key,
        message: `Operation ${o.key} was added.`,
      });
  c.an.limits(findings);
  return findings;
}

/** Compares two AsyncAPI documents operation by operation and message by message. */
export function diffAsyncApi(baseline: unknown, candidate: unknown): DiffResult {
  if (!isObj(baseline) || !isObj(candidate)) return notAnalysable(EVENT_DIFF_RULES_VERSION);
  const findings = diffOperations(
    [baseline, candidate],
    eventOperations(baseline),
    eventOperations(candidate),
  );
  return {
    compatibility: verdict(findings),
    findings: capFindings(findings),
    rulesVersion: EVENT_DIFF_RULES_VERSION,
  };
}

/** The single operation of a JSON Schema event contract: `EVENT <title>` carrying the schema. */
function eventOf(doc: Obj): EventOperation {
  const name = typeof doc.title === 'string' ? doc.title : '';
  return {
    key: `EVENT ${name}`,
    action: 'SEND', // the provider emits the event; consumers read it
    channel: name,
    operationId: null,
    summary: null,
    messages: [{ name: 'payload', payload: doc }],
  };
}

/** Compares two JSON Schema (Draft 2020-12) event payload schemas. */
export function diffEventSchemas(baseline: unknown, candidate: unknown): DiffResult {
  if (!isObj(baseline) || !isObj(candidate)) return notAnalysable(EVENT_DIFF_RULES_VERSION);
  const findings = diffOperations([baseline, candidate], [eventOf(baseline)], [eventOf(candidate)]);
  return {
    compatibility: verdict(findings),
    findings: capFindings(findings),
    rulesVersion: EVENT_DIFF_RULES_VERSION,
  };
}

/** The diff rules of a protocol: `aicos-openapi-diff@1` or `aicos-event-diff@1`. */
export function diffForProtocol(
  protocol: InterfaceProtocol,
  baseline: unknown,
  candidate: unknown,
): DiffResult {
  if (protocol === 'asyncapi') return diffAsyncApi(baseline, candidate);
  if (protocol === 'json_schema_event') return diffEventSchemas(baseline, candidate);
  return diffContracts(baseline, candidate);
}

/**
 * Operations (`METHOD /path`, `SEND channel`, `EVENT name`) that a finding concerns. Findings are
 * located as `<operation key>` or `<operation key> <detail>`.
 */
export function affectedOperations(
  findings: Finding[],
  operations: readonly string[],
  severities: readonly Finding['severity'][] = ['breaking', 'unknown', 'potentially_breaking'],
): string[] {
  const relevant = findings.filter((f) => severities.includes(f.severity));
  return operations.filter((op) =>
    relevant.some((f) => f.location === op || f.location.startsWith(`${op} `)),
  );
}
