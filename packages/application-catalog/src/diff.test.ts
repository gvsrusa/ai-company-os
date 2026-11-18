import { describe, expect, it } from 'vitest';
import { diffContracts } from './diff.js';

const base = () => ({
  openapi: '3.1.0',
  info: { title: 'Orders', version: '1.0.0' },
  paths: {
    '/orders/{orderId}': {
      parameters: [{ name: 'orderId', in: 'path', required: true, schema: { type: 'string' } }],
      get: {
        operationId: 'getOrder',
        parameters: [
          {
            name: 'expand',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['items', 'customer'] },
          },
        ],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
        },
      },
    },
    '/orders': {
      post: {
        operationId: 'createOrder',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['customerId'],
                properties: { customerId: { type: 'string' }, note: { type: 'string' } },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'created',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Order: {
        type: 'object',
        required: ['id', 'totalCents', 'status'],
        properties: {
          id: { type: 'string' },
          totalCents: { type: 'integer' },
          status: { type: 'string', enum: ['open', 'paid'] },
          items: {
            type: 'array',
            items: { type: 'object', properties: { sku: { type: 'string' } } },
          },
        },
      },
    },
  },
});
type Doc = ReturnType<typeof base>;
const mutate = (fn: (d: Doc) => void) => {
  const d = base();
  fn(d);
  return d;
};
const rules = (r: ReturnType<typeof diffContracts>) => r.findings.map((f) => f.rule);

describe('contract diff (LIF-006)', () => {
  it('identical contracts are compatible', () => {
    expect(diffContracts(base(), base())).toMatchObject({
      compatibility: 'compatible',
      findings: [],
    });
  });
  it('adding an operation or an optional response field is compatible', () => {
    const r = diffContracts(
      base(),
      mutate((d) => {
        (d.paths as Record<string, unknown>)['/health'] = {
          get: { responses: { '200': { description: 'ok' } } },
        };
        (d.components.schemas.Order.properties as Record<string, unknown>).currency = {
          type: 'string',
        };
      }),
    );
    expect(r.compatibility).toBe('compatible');
    expect(rules(r)).toEqual(['operation-added']);
  });
  it('removing a consumed response field is breaking (seeded scenario)', () => {
    const r = diffContracts(
      base(),
      mutate((d) => {
        delete (d.components.schemas.Order.properties as Record<string, unknown>).totalCents;
        d.components.schemas.Order.required = ['id', 'status'];
      }),
    );
    expect(r.compatibility).toBe('breaking');
    expect(rules(r)).toContain('response-property-removed');
    expect(r.findings.find((f) => f.rule === 'response-property-removed')?.location).toBe(
      'GET /orders/{orderId} 200.totalCents',
    );
  });
  it('changing a field type is breaking', () => {
    const r = diffContracts(
      base(),
      mutate((d) => {
        (
          d.components.schemas.Order.properties as Record<string, { type: string }>
        ).totalCents!.type = 'string';
      }),
    );
    expect(rules(r)).toContain('response-type-changed');
  });
  it('removing an operation or a success response is breaking', () => {
    expect(
      rules(
        diffContracts(
          base(),
          mutate((d) => delete (d.paths as Record<string, unknown>)['/orders']),
        ),
      ),
    ).toContain('operation-removed');
    expect(
      rules(
        diffContracts(
          base(),
          mutate(
            (d) =>
              delete (d.paths['/orders/{orderId}'].get.responses as Record<string, unknown>)['200'],
          ),
        ),
      ),
    ).toContain('success-response-removed');
  });
  it('a newly required request field or parameter is breaking', () => {
    expect(
      rules(
        diffContracts(
          base(),
          mutate((d) =>
            d.paths['/orders'].post.requestBody.content['application/json'].schema.required.push(
              'note',
            ),
          ),
        ),
      ),
    ).toContain('request-property-required');
    expect(
      rules(
        diffContracts(
          base(),
          mutate((d) => (d.paths['/orders/{orderId}'].get.parameters[0]!.required = true)),
        ),
      ),
    ).toContain('parameter-now-required');
  });
  it('narrowing an accepted enum is breaking; widening a returned enum is potentially breaking', () => {
    expect(
      rules(
        diffContracts(
          base(),
          mutate((d) => (d.paths['/orders/{orderId}'].get.parameters[0]!.schema.enum = ['items'])),
        ),
      ),
    ).toContain('request-enum-narrowed');
    const r = diffContracts(
      base(),
      mutate(
        (d) => (d.components.schemas.Order.properties.status.enum = ['open', 'paid', 'refunded']),
      ),
    );
    expect(r.compatibility).toBe('potentially_breaking');
  });
  it('composed schemas that change are reported as unknown, never as safe', () => {
    const r = diffContracts(
      mutate(
        (d) =>
          ((d.components.schemas.Order.properties as Record<string, unknown>).extra = {
            oneOf: [{ type: 'string' }, { type: 'integer' }],
          }),
      ),
      mutate(
        (d) =>
          ((d.components.schemas.Order.properties as Record<string, unknown>).extra = {
            oneOf: [{ type: 'string' }],
          }),
      ),
    );
    expect(r.compatibility).toBe('unknown');
  });
  it('a nested array item field removal is breaking', () => {
    expect(
      rules(
        diffContracts(
          base(),
          mutate(
            (d) =>
              delete (
                d.components.schemas.Order.properties.items.items.properties as Record<
                  string,
                  unknown
                >
              ).sku,
          ),
        ),
      ),
    ).toContain('response-property-removed');
  });
  it('non-objects are unknown', () => {
    expect(diffContracts(null, base()).compatibility).toBe('unknown');
  });
});

describe('hostile and edge-case OpenAPI schemas (fix round 1)', () => {
  const api = (schemas: Record<string, unknown>) => ({
    openapi: '3.1.0',
    info: { title: 'x', version: '1' },
    paths: {
      '/n': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
            },
          },
        },
      },
    },
    components: { schemas },
  });
  it('self-referencing schemas finish quickly', () => {
    const props: Record<string, unknown> = {};
    for (let i = 0; i < 30; i++) props[`p${i}`] = { $ref: '#/components/schemas/Node' };
    const base = api({ Node: { type: 'object', properties: props } });
    const t = Date.now();
    expect(diffContracts(base, structuredClone(base)).compatibility).toBe('compatible');
    expect(Date.now() - t).toBeLessThan(1000);
  });
  it('composed schemas with a changed $ref target are unknown', () => {
    const doc = (t: string) =>
      api({
        Node: {
          type: 'object',
          properties: { a: { oneOf: [{ $ref: '#/components/schemas/A' }] } },
        },
        A: { type: 'object', properties: { x: { type: t } } },
      });
    expect(diffContracts(doc('string'), doc('integer')).compatibility).toBe('unknown');
  });
  it('too-deep schemas are unknown and prototype names are ordinary', () => {
    let b: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 40; i++) b = { type: 'object', properties: { n: b } };
    const deep = diffContracts(api({ Node: b }), api({ Node: structuredClone(b) }));
    expect(deep.findings.map((f) => f.rule)).toEqual(['analysis-depth-exceeded']);
    const proto = diffContracts(
      api({ Node: { type: 'object', properties: { toString: { type: 'string' } } } }),
      api({ Node: { type: 'object', properties: {} } }),
    );
    expect(proto.findings.map((f) => f.rule)).toEqual(['response-property-removed']);
  });
});

describe('memoised OpenAPI comparisons keep their verdict (fix round 2)', () => {
  const doc = (t: string) => ({
    openapi: '3.1.0',
    info: { title: 't', version: '1' },
    paths: {
      '/x': {
        get: {
          responses: {
            '200': {
              description: 'ok',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      a: { oneOf: [{ $ref: '#/components/schemas/X' }] },
                      b: { oneOf: [{ $ref: '#/components/schemas/X' }] },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: { schemas: { X: { type: t } } },
  });
  it('a changed shared target is reported at the second location too', () => {
    const r = diffContracts(doc('string'), doc('integer'));
    expect(r.findings.map((f) => [f.rule, f.location])).toEqual([
      ['complex-schema-changed', 'GET /x 200.a'],
      ['complex-schema-changed', 'GET /x 200.b'],
    ]);
  });
  it('a changed object-valued additionalProperties is unknown', () => {
    const d = (t: string) => {
      const x = doc('string') as unknown as {
        components: { schemas: Record<string, unknown> };
      };
      x.components.schemas.X = { type: 'object', additionalProperties: { type: t } };
      return x;
    };
    expect(diffContracts(d('string'), d('integer')).compatibility).toBe('unknown');
  });
});
