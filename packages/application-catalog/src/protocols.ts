import { z } from 'zod';
import {
  danglingRefs,
  exceedsNesting,
  externalRefs,
  isObj,
  MAX_NESTING,
  own,
  resolveLocal,
  type Obj,
} from './json-pointer.js';
import { contractDigest } from './digest.js';
import { validateOpenApi, type ContractOperation } from './openapi.js';

/**
 * Contract protocols an interface can publish (LIF-011, ADR-0044). The protocol is chosen when
 * the interface is created and never changes; every version is validated, content-addressed,
 * diffed and granted under the rules of that protocol.
 */
export const INTERFACE_PROTOCOLS = ['openapi', 'asyncapi', 'json_schema_event'] as const;
export type InterfaceProtocol = (typeof INTERFACE_PROTOCOLS)[number];

export type ProtocolCheck =
  | {
      ok: true;
      protocol: InterfaceProtocol;
      /** The document's own version marker (`openapi`, `asyncapi` or `$schema`). */
      specVersion: string;
      title: string;
      operations: ContractOperation[];
    }
  | { ok: false; errors: string[] };

const MAX_OPERATIONS = 2000;
const MAX_ERRORS = 20;
export const JSON_SCHEMA_2020_12 = 'https://json-schema.org/draft/2020-12/schema';
/** Channel addresses and event names become grant operations (`SEND <channel>`): no whitespace. */
const NAME = /^\S{1,300}$/;
const EVENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** Re-reports a nested parse's issues at their own paths (unions would only say "Invalid input"). */
function forward(r: { success: boolean; error?: z.ZodError }, ctx: z.RefinementCtx) {
  if (!r.success && r.error)
    for (const i of r.error.issues)
      ctx.addIssue({ code: 'custom', message: i.message, path: i.path as PropertyKey[] });
}

// ------------------------------------------------------------------ JSON Schema (payloads)
const TypeName = z.enum(['null', 'boolean', 'object', 'array', 'number', 'integer', 'string']);
/**
 * Structural check of a JSON Schema: the keywords this platform reasons about must have the
 * right shape. Other keywords are allowed (JSON Schema ignores unknown keywords) and anything the
 * diff does not understand is reported as `unknown`, never as compatible.
 */
export const JsonSchema: z.ZodType<unknown> = z.unknown().superRefine((v, ctx) => {
  if (typeof v === 'boolean') return;
  if (!isObj(v)) {
    ctx.addIssue({ code: 'custom', message: 'must be a JSON Schema (an object or a boolean)' });
    return;
  }
  forward(JsonSchemaObject.safeParse(v), ctx);
});
const JsonSchemaObject = z
  .object({
    $schema: z.string().optional(),
    $id: z.string().optional(),
    $ref: z.string().optional(),
    $defs: z.record(z.string(), JsonSchema).optional(),
    definitions: z.record(z.string(), JsonSchema).optional(),
    type: z.union([TypeName, z.array(TypeName).min(1)]).optional(),
    properties: z.record(z.string(), JsonSchema).optional(),
    required: z.array(z.string()).optional(),
    items: JsonSchema.optional(),
    prefixItems: z.array(JsonSchema).optional(),
    additionalProperties: JsonSchema.optional(),
    patternProperties: z.record(z.string(), JsonSchema).optional(),
    enum: z.array(z.unknown()).optional(),
    allOf: z.array(JsonSchema).min(1).optional(),
    anyOf: z.array(JsonSchema).min(1).optional(),
    oneOf: z.array(JsonSchema).min(1).optional(),
    not: JsonSchema.optional(),
    title: z.string().optional(),
    description: z.string().optional(),
    format: z.string().optional(),
  })
  .catchall(z.unknown());

// ------------------------------------------------------------------ AsyncAPI (2.x and 3.0)
/** A strict object that also admits specification extensions (`x-*`). */
function spec<T extends z.ZodRawShape>(shape: T) {
  return z
    .object(shape)
    .catchall(z.unknown())
    .superRefine((v, ctx) => {
      for (const k of Object.keys(v))
        if (!(k in shape) && !k.startsWith('x-'))
          ctx.addIssue({ code: 'custom', message: `unknown field "${k}"`, path: [k] });
    });
}
const Ref = z.object({ $ref: z.string().startsWith('#') }).strict();
/** A Reference Object, or else the given object (with that object's own error messages). */
const refOr = (schema: z.ZodType<unknown>): z.ZodType<unknown> =>
  z.unknown().superRefine((v, ctx) => {
    forward((isObj(v) && '$ref' in v ? Ref : schema).safeParse(v), ctx);
  });
const Any = z.unknown().optional();
const Text = z.string().max(10_000).optional();
const ExternalDocs = Any;
const Tags = z.array(z.unknown()).optional();

/** Only JSON Schema payloads are analysable; Avro, RAML, Protobuf … are refused. */
const jsonSchemaFormat = (f: string | undefined) =>
  f === undefined ||
  f.startsWith('application/vnd.aai.asyncapi') ||
  f.startsWith('application/schema+json');
const SchemaFormat = z
  .string()
  .optional()
  .refine(jsonSchemaFormat, 'only JSON Schema payloads are supported (schemaFormat)');

const Info2 = spec({
  title: z.string().min(1).max(300),
  version: z.string().min(1).max(100),
  description: Text,
  termsOfService: Any,
  contact: Any,
  license: Any,
});
const Message2 = spec({
  messageId: z.string().optional(),
  name: z.string().optional(),
  title: z.string().optional(),
  summary: Text,
  description: Text,
  contentType: z.string().optional(),
  schemaFormat: SchemaFormat,
  payload: JsonSchema.optional(),
  headers: JsonSchema.optional(),
  correlationId: Any,
  tags: Tags,
  externalDocs: ExternalDocs,
  bindings: Any,
  examples: Any,
  traits: Any,
});
const MessageRef2 = refOr(Message2);
const Operation2 = spec({
  operationId: z.string().optional(),
  summary: Text,
  description: Text,
  security: Any,
  tags: Tags,
  externalDocs: ExternalDocs,
  bindings: Any,
  traits: Any,
  message: z
    .unknown()
    .superRefine((v, ctx) => {
      const oneOf = z.object({ oneOf: z.array(MessageRef2).min(1) }).strict();
      forward((isObj(v) && 'oneOf' in v ? oneOf : MessageRef2).safeParse(v), ctx);
    })
    .optional(),
});
const Channel2 = spec({
  description: Text,
  servers: z.array(z.string()).optional(),
  subscribe: Operation2.optional(),
  publish: Operation2.optional(),
  parameters: Any,
  bindings: Any,
});
const Components2 = spec({
  schemas: z.record(z.string(), JsonSchema).optional(),
  messages: z.record(z.string(), MessageRef2).optional(),
  servers: Any,
  serverVariables: Any,
  channels: Any,
  securitySchemes: Any,
  parameters: Any,
  correlationIds: Any,
  operationTraits: Any,
  messageTraits: Any,
  serverBindings: Any,
  channelBindings: Any,
  operationBindings: Any,
  messageBindings: Any,
});
export const AsyncApi2Document = spec({
  asyncapi: z.string().regex(/^2\.[0-6]\.\d+$/),
  id: z.string().optional(),
  info: Info2,
  servers: Any,
  defaultContentType: z.string().optional(),
  channels: z.record(z.string(), Channel2),
  components: Components2.optional(),
  tags: Tags,
  externalDocs: ExternalDocs,
});

const Info3 = spec({
  title: z.string().min(1).max(300),
  version: z.string().min(1).max(100),
  description: Text,
  termsOfService: Any,
  contact: Any,
  license: Any,
  tags: Tags,
  externalDocs: ExternalDocs,
});
/** 3.0 payloads are a Schema, a reference, or a Multi Format Schema whose format is JSON Schema. */
const MultiFormat = z.object({ schemaFormat: SchemaFormat, schema: JsonSchema }).strict();
const Payload3 = refOr(
  z.unknown().superRefine((v, ctx) => {
    forward((isObj(v) && 'schemaFormat' in v ? MultiFormat : JsonSchema).safeParse(v), ctx);
  }),
);
const Message3 = spec({
  name: z.string().optional(),
  title: z.string().optional(),
  summary: Text,
  description: Text,
  contentType: z.string().optional(),
  payload: Payload3.optional(),
  headers: Payload3.optional(),
  correlationId: Any,
  tags: Tags,
  externalDocs: ExternalDocs,
  bindings: Any,
  examples: Any,
  traits: Any,
});
const MessageRef3 = refOr(Message3);
const Channel3 = spec({
  address: z.string().nullable().optional(),
  messages: z.record(z.string(), MessageRef3).optional(),
  title: z.string().optional(),
  summary: Text,
  description: Text,
  servers: z.array(Ref).optional(),
  parameters: Any,
  tags: Tags,
  externalDocs: ExternalDocs,
  bindings: Any,
});
const Operation3 = spec({
  action: z.enum(['send', 'receive']),
  channel: Ref,
  title: z.string().optional(),
  summary: Text,
  description: Text,
  security: Any,
  tags: Tags,
  externalDocs: ExternalDocs,
  bindings: Any,
  traits: Any,
  messages: z.array(Ref).optional(),
  reply: Any,
});
const Components3 = spec({
  schemas: z.record(z.string(), Payload3).optional(),
  messages: z.record(z.string(), MessageRef3).optional(),
  channels: z.record(z.string(), refOr(Channel3)).optional(),
  operations: z.record(z.string(), refOr(Operation3)).optional(),
  servers: Any,
  serverVariables: Any,
  securitySchemes: Any,
  parameters: Any,
  correlationIds: Any,
  replies: Any,
  replyAddresses: Any,
  externalDocs: Any,
  tags: Any,
  operationTraits: Any,
  messageTraits: Any,
  serverBindings: Any,
  channelBindings: Any,
  operationBindings: Any,
  messageBindings: Any,
});
export const AsyncApi3Document = spec({
  asyncapi: z.string().regex(/^3\.0\.\d+$/),
  id: z.string().optional(),
  info: Info3,
  servers: Any,
  defaultContentType: z.string().optional(),
  channels: z.record(z.string(), Channel3).optional(),
  operations: z.record(z.string(), Operation3).optional(),
  components: Components3.optional(),
});

const issues = (e: z.ZodError) =>
  e.issues
    .slice(0, MAX_ERRORS)
    .map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`);

/** One message an event operation carries, keyed by a stable name. */
export interface EventMessage {
  name: string;
  payload: unknown;
}
/** An event operation: who sends on which channel, and the messages it carries. */
export interface EventOperation {
  key: string;
  action: 'SEND' | 'RECEIVE';
  channel: string;
  operationId: string | null;
  summary: string | null;
  messages: EventMessage[];
}

const refName = (ref: string) => ref.slice(ref.lastIndexOf('/') + 1);
/**
 * A message's stable name: `name`, `messageId`, the reference it came from, or — for an unnamed
 * inline message — a digest of its content. Position is never used, so reordering `oneOf` is not
 * a change; an unnamed message whose content changes reads as removed + added (conservative).
 */
const messageName = (m: unknown, ref: string | null) => {
  if (isObj(m)) {
    const name = own(m, 'name');
    const id = own(m, 'messageId');
    if (typeof name === 'string' && name) return name;
    if (typeof id === 'string' && id) return id;
  }
  return ref ? refName(ref) : `unnamed-${contractDigest(m ?? null).slice(7, 19)}`;
};
const payloadOf = (doc: Obj, m: unknown): unknown => {
  const msg = resolveLocal(doc, m);
  if (!isObj(msg)) return undefined;
  const p = resolveLocal(doc, msg.payload);
  // 3.0 Multi Format Schema: the schema itself (format already checked to be JSON Schema).
  if (isObj(p) && 'schemaFormat' in p && 'schema' in p) return p.schema;
  return msg.payload;
};

/**
 * The event operations of an AsyncAPI document, from the application's own perspective (as
 * AsyncAPI 3.0 defines it). In 2.x, `subscribe` means other applications subscribe to messages
 * this application SENDS, and `publish` means they publish messages this application RECEIVES.
 */
export function eventOperations(doc: unknown): EventOperation[] {
  if (!isObj(doc) || typeof doc.asyncapi !== 'string') return [];
  const ops = new Map<string, EventOperation>();
  const add = (
    action: 'SEND' | 'RECEIVE',
    channel: string,
    operationId: string | null,
    summary: string | null,
    messages: EventMessage[],
  ) => {
    const key = `${action} ${channel}`;
    const cur = ops.get(key);
    if (cur) {
      for (const m of messages)
        if (!cur.messages.some((x) => x.name === m.name)) cur.messages.push(m);
      return;
    }
    ops.set(key, { key, action, channel, operationId, summary, messages: [...messages] });
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  if (doc.asyncapi.startsWith('2.')) {
    const channels = isObj(doc.channels) ? doc.channels : {};
    for (const [name, ch] of Object.entries(channels)) {
      if (!isObj(ch)) continue;
      for (const [verb, action] of [
        ['subscribe', 'SEND'],
        ['publish', 'RECEIVE'],
      ] as const) {
        const op = ch[verb];
        if (!isObj(op)) continue;
        const holder = resolveLocal(doc, op.message);
        const list: { node: unknown; ref: string | null }[] = [];
        if (isObj(holder) && Array.isArray(holder.oneOf))
          for (const m of holder.oneOf)
            list.push({ node: m, ref: isObj(m) && typeof m.$ref === 'string' ? m.$ref : null });
        else if (op.message !== undefined)
          list.push({
            node: op.message,
            ref: isObj(op.message) && typeof op.message.$ref === 'string' ? op.message.$ref : null,
          });
        add(
          action,
          name,
          str(op.operationId),
          str(op.summary),
          list.map((m) => ({
            name: messageName(resolveLocal(doc, m.node), m.ref),
            payload: payloadOf(doc, m.node),
          })),
        );
      }
    }
  } else {
    const operations = isObj(doc.operations) ? doc.operations : {};
    for (const [id, op] of Object.entries(operations)) {
      if (!isObj(op) || !isObj(op.channel) || typeof op.channel.$ref !== 'string') continue;
      const channelRef = op.channel.$ref;
      const channel = resolveLocal(doc, op.channel);
      if (!isObj(channel)) continue;
      const address =
        typeof channel.address === 'string' && channel.address ? channel.address : null;
      const refs: string[] = Array.isArray(op.messages)
        ? op.messages.flatMap((m) => (isObj(m) && typeof m.$ref === 'string' ? [m.$ref] : []))
        : Object.keys(isObj(channel.messages) ? channel.messages : {}).map(
            (k) => `${channelRef}/messages/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`,
          );
      add(
        op.action === 'receive' ? 'RECEIVE' : 'SEND',
        address ?? refName(channelRef),
        id,
        str(op.summary) ?? str(op.title),
        refs.map((ref) => ({
          name: messageName(resolveLocal(doc, { $ref: ref }), ref),
          payload: payloadOf(doc, { $ref: ref }),
        })),
      );
    }
  }
  return [...ops.values()].sort((a, b) => a.key.localeCompare(b.key));
}

function validateAsyncApi(doc: Obj): ProtocolCheck {
  const v = doc.asyncapi;
  const parsed =
    typeof v === 'string' && /^2\.[0-6]\.\d+$/.test(v)
      ? AsyncApi2Document.safeParse(doc)
      : typeof v === 'string' && /^3\.0\.\d+$/.test(v)
        ? AsyncApi3Document.safeParse(doc)
        : null;
  if (!parsed)
    return {
      ok: false,
      errors: [
        `unsupported AsyncAPI version ${JSON.stringify(v ?? null)}: only 2.0–2.6 and 3.0 JSON documents are supported`,
      ],
    };
  if (!parsed.success) return { ok: false, errors: issues(parsed.error) };
  const errors: string[] = [];
  // 3.0 operations must point at a channel of this document (not one under components).
  if (isObj(doc.operations))
    for (const [id, op] of Object.entries(doc.operations)) {
      const ref = isObj(op) && isObj(op.channel) ? op.channel.$ref : undefined;
      if (typeof ref !== 'string' || !/^#\/channels\/[^/]+$/.test(ref))
        errors.push(`operations.${id}.channel: must reference a channel under #/channels`);
    }
  const operations = eventOperations(doc);
  for (const op of operations)
    if (!NAME.test(op.channel))
      errors.push(`channel ${JSON.stringify(op.channel)}: must be 1–300 characters, no spaces`);
  if (operations.length === 0) errors.push('the document declares no operations');
  if (errors.length) return { ok: false, errors: errors.slice(0, MAX_ERRORS) };
  const info = doc.info as Obj;
  return {
    ok: true,
    protocol: 'asyncapi',
    specVersion: v as string,
    title: info.title as string,
    operations: operations.map((o) => ({
      method: o.action,
      path: o.channel,
      operationId: o.operationId,
      summary: o.summary,
    })),
  };
}

function validateEventSchema(doc: Obj): ProtocolCheck {
  const schema = typeof doc.$schema === 'string' ? doc.$schema.replace(/#$/, '') : null;
  if (schema !== JSON_SCHEMA_2020_12)
    return {
      ok: false,
      errors: [`$schema must be "${JSON_SCHEMA_2020_12}" (only JSON Schema Draft 2020-12)`],
    };
  const parsed = JsonSchema.safeParse(doc);
  if (!parsed.success) return { ok: false, errors: issues(parsed.error) };
  if (typeof doc.title !== 'string' || !EVENT_NAME.test(doc.title))
    return {
      ok: false,
      errors: [
        'title must name the event (letters, digits, ".", "_", ":", "-"; at most 200 characters), e.g. "orders.order-created"',
      ],
    };
  return {
    ok: true,
    protocol: 'json_schema_event',
    specVersion: JSON_SCHEMA_2020_12,
    title: doc.title,
    operations: [
      {
        method: 'EVENT',
        path: doc.title,
        operationId: null,
        summary: typeof doc.description === 'string' ? doc.description.slice(0, 300) : null,
      },
    ],
  };
}

/**
 * Validates a contract for the interface's protocol (LIF-004, LIF-011). Every protocol refuses
 * external references outright: resolving them would fetch attacker-chosen URLs (SSRF) and make
 * the snapshot non-reproducible.
 */
export async function validateContract(
  protocol: InterfaceProtocol,
  doc: unknown,
): Promise<ProtocolCheck> {
  if (protocol === 'openapi') {
    const r = await validateOpenApi(doc);
    return r.ok
      ? { ok: true, protocol, specVersion: r.openapi, title: r.title, operations: r.operations }
      : r;
  }
  if (!isObj(doc)) return { ok: false, errors: ['contract must be a JSON object'] };
  if (exceedsNesting(doc))
    return { ok: false, errors: [`contract is nested deeper than ${MAX_NESTING} levels`] };
  try {
    const ext = externalRefs(doc);
    if (ext.length)
      return {
        ok: false,
        errors: ext.slice(0, 10).map((r) => `external $ref not allowed (${r})`),
      };
    const dangling = danglingRefs(doc);
    if (dangling.length)
      return {
        ok: false,
        errors: dangling.slice(0, 10).map((r) => `$ref does not resolve in the document (${r})`),
      };
    const r = protocol === 'asyncapi' ? validateAsyncApi(doc) : validateEventSchema(doc);
    if (r.ok && r.operations.length > MAX_OPERATIONS)
      return { ok: false, errors: [`too many operations (max ${MAX_OPERATIONS})`] };
    return r;
  } catch (e) {
    // Untrusted input must never surface as a server error (stack exhaustion, malformed URIs).
    if (e instanceof RangeError || e instanceof URIError)
      return { ok: false, errors: [`contract could not be analysed: ${e.message.slice(0, 200)}`] };
    throw e;
  }
}

/** What a protocol's contract is called in messages to people. */
export const PROTOCOL_LABEL: Record<InterfaceProtocol, string> = {
  openapi: 'OpenAPI document',
  asyncapi: 'AsyncAPI document',
  json_schema_event: 'JSON Schema (Draft 2020-12) event schema',
};
