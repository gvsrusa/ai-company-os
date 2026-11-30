import { describe, expect, it } from 'vitest';
import { contractDigest, eventOperations, validateContract } from './index.js';
import { asyncApi2, asyncApi3, orderCreatedEvent } from './test-fixtures.js';

const errorsOf = async (p: Parameters<typeof validateContract>[0], doc: unknown) => {
  const r = await validateContract(p, doc);
  if (r.ok) throw new Error('expected the contract to be refused');
  return r.errors;
};

describe('AsyncAPI contracts (LIF-011)', () => {
  it('accepts a 3.0 document and lists SEND/RECEIVE operations by channel address', async () => {
    const r = await validateContract('asyncapi', asyncApi3());
    expect(r).toEqual({
      ok: true,
      protocol: 'asyncapi',
      specVersion: '3.0.0',
      title: 'Order events',
      operations: [
        {
          method: 'RECEIVE',
          path: 'payments.requested',
          operationId: 'receivePaymentRequested',
          summary: null,
        },
        {
          method: 'SEND',
          path: 'orders.created',
          operationId: 'publishOrderCreated',
          summary: 'An order was placed',
        },
      ],
    });
  });

  it('normalizes 2.x subscribe/publish to SEND/RECEIVE from the application’s perspective', async () => {
    const r = await validateContract('asyncapi', asyncApi2());
    expect(r.ok && r.operations.map((o) => `${o.method} ${o.path}`)).toEqual([
      'RECEIVE payments.requested',
      'SEND orders.created',
    ]);
    const ops = eventOperations(asyncApi2());
    expect(ops.map((o) => [o.key, o.messages.map((m) => m.name)])).toEqual([
      ['RECEIVE payments.requested', ['PaymentRequested']],
      ['SEND orders.created', ['OrderCreated']],
    ]);
  });

  it('refuses unsupported versions with a clear error', async () => {
    for (const v of ['1.2.0', '2.7.0', '3.1.0', 3, undefined]) {
      const doc = { ...asyncApi3(), asyncapi: v };
      expect((await errorsOf('asyncapi', doc))[0]).toMatch(/unsupported AsyncAPI version/);
    }
  });

  it('refuses external $ref (SSRF / non-reproducible snapshot) and dangling local refs', async () => {
    const evil = asyncApi3();
    (evil.components.schemas as Record<string, unknown>).Order = {
      $ref: 'https://169.254.169.254/latest/meta-data',
    };
    expect((await errorsOf('asyncapi', evil))[0]).toMatch(/external \$ref not allowed/);
    const dangling = asyncApi3();
    dangling.operations.publishOrderCreated.channel = { $ref: '#/channels/nope' };
    expect((await errorsOf('asyncapi', dangling))[0]).toMatch(/does not resolve/);
  });

  it('is strict about structure: unknown fields, wrong types, non-JSON-Schema payloads', async () => {
    const unknown = { ...asyncApi3(), surprise: true };
    expect(await errorsOf('asyncapi', unknown)).toContain('surprise: unknown field "surprise"');
    // Specification extensions are allowed.
    expect((await validateContract('asyncapi', { ...asyncApi3(), 'x-team': 'commerce' })).ok).toBe(
      true,
    );
    const badAction = asyncApi3() as unknown as {
      operations: { publishOrderCreated: { action: string } };
    };
    badAction.operations.publishOrderCreated.action = 'publish';
    expect((await errorsOf('asyncapi', badAction))[0]).toMatch(/operations\.publishOrderCreated/);
    const avro = asyncApi3();
    (avro.channels.paymentRequested.messages.PaymentRequested as Record<string, unknown>).payload =
      { schemaFormat: 'application/vnd.apache.avro;version=1.9.0', schema: { type: 'record' } };
    expect((await errorsOf('asyncapi', avro)).join(' ')).toMatch(/only JSON Schema payloads/);
    const badSchema = asyncApi3();
    (badSchema.components.schemas.Order as Record<string, unknown>).required = 'id';
    expect((await errorsOf('asyncapi', badSchema)).join(' ')).toMatch(/required/);
  });

  it('reports nested message alternatives before unknown sibling fields', async () => {
    const doc = {
      asyncapi: '2.6.0',
      info: { title: 'Receipts', version: '1' },
      channels: { receipts: { subscribe: { message: { oneOf: [], extra: true } } } },
    };
    expect(await errorsOf('asyncapi', doc)).toEqual([
      'channels.receipts.subscribe.message.oneOf: Too small: expected array to have >=1 items',
      'channels.receipts.subscribe.message: Unrecognized key: "extra"',
    ]);
  });

  it('refuses channels whose address cannot be an operation name and documents without operations', async () => {
    const spaced = asyncApi3();
    spaced.channels.orderCreated.address = 'orders created';
    expect((await errorsOf('asyncapi', spaced))[0]).toMatch(/no spaces/);
    const empty = { ...asyncApi3(), operations: {} };
    expect(await errorsOf('asyncapi', empty)).toEqual(['the document declares no operations']);
  });

  it('a 3.0 operation must reference a channel of the document', async () => {
    const d = asyncApi3();
    d.operations.publishOrderCreated.channel = { $ref: '#/components/messages/OrderCreated' };
    expect(await errorsOf('asyncapi', d)).toEqual([
      'operations.publishOrderCreated.channel: must reference a channel under #/channels',
    ]);
  });
});

describe('JSON Schema event contracts (LIF-011)', () => {
  it('accepts a self-contained Draft 2020-12 schema as the single EVENT operation', async () => {
    expect(await validateContract('json_schema_event', orderCreatedEvent())).toEqual({
      ok: true,
      protocol: 'json_schema_event',
      specVersion: 'https://json-schema.org/draft/2020-12/schema',
      title: 'orders.order-created',
      operations: [
        {
          method: 'EVENT',
          path: 'orders.order-created',
          operationId: null,
          summary: 'Emitted once when an order is placed.',
        },
      ],
    });
  });

  it('refuses other drafts, unnamed events, external and dangling refs, malformed keywords', async () => {
    expect(
      (
        await errorsOf('json_schema_event', {
          ...orderCreatedEvent(),
          $schema: 'http://json-schema.org/draft-07/schema#',
        })
      )[0],
    ).toMatch(/Draft 2020-12/);
    expect(
      (await errorsOf('json_schema_event', { ...orderCreatedEvent(), title: 'Order created' }))[0],
    ).toMatch(/title must name the event/);
    const ext = orderCreatedEvent();
    ext.properties.customer = { $ref: 'https://schemas.example/customer.json' };
    expect((await errorsOf('json_schema_event', ext))[0]).toMatch(/external \$ref not allowed/);
    const dyn = { ...orderCreatedEvent(), $dynamicRef: 'https://x.example/s#meta' };
    expect((await errorsOf('json_schema_event', dyn))[0]).toMatch(/external \$ref not allowed/);
    const dangling = orderCreatedEvent();
    dangling.properties.customer = { $ref: '#/$defs/Nope' };
    expect((await errorsOf('json_schema_event', dangling))[0]).toMatch(/does not resolve/);
    expect(
      (await errorsOf('json_schema_event', { ...orderCreatedEvent(), type: 'map' })).join(' '),
    ).toMatch(/type/);
    expect((await errorsOf('json_schema_event', []))[0]).toBe('contract must be a JSON object');
  });

  it('digests are protocol-independent canonical content addresses', () => {
    const a = orderCreatedEvent();
    // Same content, keys in reverse order.
    const b = Object.fromEntries(Object.entries(a).reverse());
    expect(contractDigest(b)).toBe(contractDigest(a));
  });
});

describe('OpenAPI through validateContract', () => {
  it('keeps the OpenAPI rules', async () => {
    expect((await errorsOf('openapi', asyncApi3()))[0]).toMatch(/OpenAPI 3\.0\.x and 3\.1\.x/);
  });
});

describe('untrusted documents never throw (fix round 1)', () => {
  const D = 'https://json-schema.org/draft/2020-12/schema';
  it('a malformed percent-encoded $ref is a validation error', async () => {
    const r = await validateContract('json_schema_event', {
      $schema: D,
      title: 'e.x',
      properties: { a: { $ref: '#/%ZZ' } },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/does not resolve/);
  });
  it('deep nesting is refused before any recursive walk, for every protocol', async () => {
    let d: Record<string, unknown> = {};
    for (let i = 0; i < 20_000; i++) d = { properties: { a: d } };
    for (const p of ['json_schema_event', 'asyncapi', 'openapi'] as const) {
      const r = await validateContract(p, { $schema: D, title: 'e.x', openapi: '3.1.0', ...d });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors[0]).toMatch(/nested deeper than 64 levels/);
    }
  });
});

describe('list limits (fix round 2)', () => {
  it('refuses enum and required lists longer than 5,000 values for every protocol', async () => {
    const big = [...Array(20_000).keys()];
    const r = await validateContract('json_schema_event', {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      title: 'e.x',
      properties: { a: { enum: big } },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/#\/properties\/a\/enum: lists more than 5000 values/);
    const o = await validateContract('openapi', {
      openapi: '3.1.0',
      info: { title: 't', version: '1' },
      paths: {},
      components: { schemas: { X: { type: 'object', required: big.map(String) } } },
    });
    expect(o.ok).toBe(false);
    const a = asyncApi3();
    (a.components.schemas.Order as Record<string, unknown>).enum = big;
    expect((await validateContract('asyncapi', a)).ok).toBe(false);
  });
});
