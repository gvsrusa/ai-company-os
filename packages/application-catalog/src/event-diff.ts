import { diffContracts, type Compatibility, type DiffResult, type Finding } from './diff.js';
import { isObj, resolveLocal, type Obj } from './json-pointer.js';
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
  const t = s.type;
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
  Array.isArray(s.enum) ? s.enum : 'const' in s ? [s.const] : undefined;

function unmodelled(base: unknown, cand: unknown, loc: string, out: Finding[]): boolean {
  if (typeof base === 'boolean' || typeof cand === 'boolean') {
    if (!same(base, cand))
      out.push({
        severity: 'unknown',
        rule: 'event-boolean-schema-changed',
        location: loc,
        message: 'A boolean schema changed; compatibility cannot be decided automatically.',
      });
    return true;
  }
  if (!isObj(base) || !isObj(cand)) return false;
  const composed = UNMODELLED.some((k) => k in base || k in cand);
  const extra = !same(base.additionalProperties, cand.additionalProperties);
  if (composed || extra) {
    if (!same(base, cand))
      out.push({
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

/** A payload the provider SENDS: consumers read it. */
function compareRead(
  docs: [Obj, Obj],
  a: unknown,
  b: unknown,
  loc: string,
  out: Finding[],
  depth = 0,
): void {
  const base = resolveLocal(docs[0], a);
  const cand = resolveLocal(docs[1], b);
  if (base === undefined || depth > 12) return;
  if (cand === undefined) {
    out.push({
      severity: 'breaking',
      rule: 'event-payload-removed',
      location: loc,
      message: 'The payload schema was removed or cannot be resolved.',
    });
    return;
  }
  if (unmodelled(base, cand, loc, out) || !isObj(base) || !isObj(cand)) return;
  const tb = typeOf(base);
  const tc = typeOf(cand);
  if (tb && tc && tb !== tc)
    out.push({
      severity: 'breaking',
      rule: 'event-field-type-changed',
      location: loc,
      message: `Type changed from ${tb} to ${tc}.`,
    });
  else if (tb && !tc)
    out.push({
      severity: 'potentially_breaking',
      rule: 'event-type-unconstrained',
      location: loc,
      message: `The value is no longer guaranteed to be ${tb}.`,
    });
  const ba = allowed(base);
  const ca = allowed(cand);
  if (ba && !ca)
    out.push({
      severity: 'potentially_breaking',
      rule: 'event-enum-widened',
      location: loc,
      message:
        'The allowed values are no longer restricted; consumers may receive values they do not handle.',
    });
  else if (ba && ca) {
    const added = ca.filter((v) => !ba.some((x) => same(x, v)));
    if (added.length)
      out.push({
        severity: 'potentially_breaking',
        rule: 'event-enum-widened',
        location: loc,
        message: `New values ${JSON.stringify(added)} may not be handled by consumers.`,
      });
  }
  const bp = isObj(base.properties) ? base.properties : {};
  const cp = isObj(cand.properties) ? cand.properties : {};
  const breq = Array.isArray(base.required) ? base.required : [];
  const creq = Array.isArray(cand.required) ? cand.required : [];
  for (const [name, ps] of Object.entries(bp)) {
    if (!(name in cp)) {
      out.push({
        severity: 'breaking',
        rule: 'event-field-removed',
        location: `${loc}.${name}`,
        message: `Field "${name}" is no longer sent.`,
      });
      continue;
    }
    if (breq.includes(name) && !creq.includes(name))
      out.push({
        severity: 'breaking',
        rule: 'event-field-optional',
        location: `${loc}.${name}`,
        message: `Field "${name}" is no longer guaranteed to be present.`,
      });
    compareRead(docs, ps, cp[name], `${loc}.${name}`, out, depth + 1);
  }
  for (const name of Object.keys(cp))
    if (!(name in bp))
      out.push({
        severity: 'info',
        rule: creq.includes(name) ? 'event-required-field-added' : 'event-field-added',
        location: `${loc}.${name}`,
        message: creq.includes(name)
          ? `New required field "${name}": the producer must send it; consumers may ignore it.`
          : `New optional field "${name}".`,
      });
  if ((tb === 'array' || tc === 'array') && (base.items !== undefined || cand.items !== undefined))
    compareRead(docs, base.items, cand.items, `${loc}[]`, out, depth + 1);
}

/** A payload the provider RECEIVES: consumers write it. */
function compareWrite(
  docs: [Obj, Obj],
  a: unknown,
  b: unknown,
  loc: string,
  out: Finding[],
  depth = 0,
): void {
  const base = resolveLocal(docs[0], a);
  const cand = resolveLocal(docs[1], b);
  if (cand === undefined || depth > 12) return;
  if (base === undefined) {
    if (isObj(cand) && Array.isArray(cand.required) && cand.required.length)
      out.push({
        severity: 'breaking',
        rule: 'event-payload-required-added',
        location: loc,
        message: 'A payload with required fields was added.',
      });
    return;
  }
  if (unmodelled(base, cand, loc, out) || !isObj(base) || !isObj(cand)) return;
  const tb = typeOf(base);
  const tc = typeOf(cand);
  if (tc && tb !== tc)
    out.push({
      severity: 'breaking',
      rule: 'event-field-type-changed',
      location: loc,
      message: `Type changed from ${tb ?? 'any'} to ${tc}.`,
    });
  const ba = allowed(base);
  const ca = allowed(cand);
  if (ca) {
    const removed = ba ? ba.filter((v) => !ca.some((x) => same(x, v))) : null;
    if (removed === null || removed.length)
      out.push({
        severity: 'breaking',
        rule: 'event-enum-narrowed',
        location: loc,
        message: removed
          ? `Accepted values ${JSON.stringify(removed)} were removed.`
          : 'The accepted values are now restricted.',
      });
  }
  const breq = Array.isArray(base.required) ? base.required : [];
  for (const r of Array.isArray(cand.required) ? cand.required : [])
    if (!breq.includes(r))
      out.push({
        severity: 'breaking',
        rule: 'event-field-required',
        location: `${loc}.${String(r)}`,
        message: `Field "${String(r)}" must now be sent.`,
      });
  const bp = isObj(base.properties) ? base.properties : {};
  const cp = isObj(cand.properties) ? cand.properties : {};
  for (const [name, ps] of Object.entries(cp))
    if (name in bp) compareWrite(docs, bp[name], ps, `${loc}.${name}`, out, depth + 1);
  if (tc === 'array' && cand.items !== undefined)
    compareWrite(docs, base.items, cand.items, `${loc}[]`, out, depth + 1);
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
  const cmap = new Map(co.map((o) => [o.key, o]));
  for (const b of bo) {
    const c = cmap.get(b.key);
    if (!c) {
      findings.push({
        severity: 'breaking',
        rule: 'operation-removed',
        location: b.key,
        message: `Operation ${b.key} was removed.`,
      });
      continue;
    }
    const sends = b.action === 'SEND';
    const cm = new Map(c.messages.map((m) => [m.name, m]));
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
      if (sends) compareRead(docs, m.payload, n.payload, loc, findings);
      else compareWrite(docs, m.payload, n.payload, loc, findings);
    }
    for (const n of c.messages)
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
  for (const c of co)
    if (!bo.some((b) => b.key === c.key))
      findings.push({
        severity: 'info',
        rule: 'operation-added',
        location: c.key,
        message: `Operation ${c.key} was added.`,
      });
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
  return { compatibility: verdict(findings), findings, rulesVersion: EVENT_DIFF_RULES_VERSION };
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
  return { compatibility: verdict(findings), findings, rulesVersion: EVENT_DIFF_RULES_VERSION };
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
