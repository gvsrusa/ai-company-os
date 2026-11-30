import { z } from 'zod';
import {
  catalogEventOperations,
  checkEventSchema,
  schemaStructureIssues,
} from '@aicos/backend-native';
import { exceedsNesting, MAX_NESTING, isObj, preflight, type Obj } from './json-pointer.js';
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

/** Re-reports a nested parse's issues at their own paths (unions would only say "Invalid input"). */
function forward(r: { success: boolean; error?: z.ZodError }, ctx: z.RefinementCtx) {
  if (!r.success && r.error)
    for (const i of r.error.issues)
      ctx.addIssue({ code: 'custom', message: i.message, path: i.path as PropertyKey[] });
}

// ------------------------------------------------------------------ JSON Schema (payloads)
export const JsonSchema: z.ZodType<unknown> = z.unknown().superRefine((value, ctx) => {
  if (value === undefined) {
    ctx.addIssue({ code: 'custom', message: 'must be a JSON Schema (an object or a boolean)' });
    return;
  }
  if (exceedsNesting(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `contract is nested deeper than ${MAX_NESTING} levels`,
    });
    return;
  }
  const issues: { path: (string | number)[]; message: string }[] = JSON.parse(
    schemaStructureIssues(JSON.stringify(value)),
  );
  for (const issue of issues) ctx.addIssue({ code: 'custom', ...issue });
});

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

export function eventOperations(doc: unknown): EventOperation[] {
  if (!isObj(doc) || typeof doc.asyncapi !== 'string') return [];
  const operations: EventOperation[] = JSON.parse(catalogEventOperations(JSON.stringify(doc)));
  for (const op of operations) {
    for (const message of op.messages) {
      if (!Object.hasOwn(message, 'payload')) message.payload = undefined;
    }
  }
  return operations;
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
  try {
    if (protocol === 'json_schema_event') {
      if (exceedsNesting(doc))
        return { ok: false, errors: [`contract is nested deeper than ${MAX_NESTING} levels`] };
      return JSON.parse(checkEventSchema(JSON.stringify(doc))) as ProtocolCheck;
    }
    const errors = preflight(doc, true);
    if (errors.length) return { ok: false, errors };
    const r = validateAsyncApi(doc);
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
