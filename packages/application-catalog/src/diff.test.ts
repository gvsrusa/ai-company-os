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
