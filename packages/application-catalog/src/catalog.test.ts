import { describe, expect, it } from 'vitest';
import { canonicalJson, contractDigest, validateOpenApi } from './index.js';

const customers = {
  openapi: '3.1.0',
  info: { title: 'Customer API', version: '1.0.0' },
  paths: {
    '/customers/{id}': {
      get: {
        operationId: 'getCustomer',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'ok',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Customer' } } },
          },
        },
      },
    },
  },
  components: {
    schemas: {
      Customer: {
        type: 'object',
        properties: { id: { type: 'string' }, email: { type: 'string' } },
        required: ['id'],
      },
    },
  },
};

describe('contract digest', () => {
  it('is independent of key order and formatting', () => {
    const reordered = JSON.parse(
      JSON.stringify({
        paths: customers.paths,
        components: customers.components,
        info: customers.info,
        openapi: '3.1.0',
      }),
    );
    expect(contractDigest(reordered)).toBe(contractDigest(customers));
    expect(contractDigest(customers)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  it('changes when any value changes', () => {
    const changed = structuredClone(customers);
    changed.components.schemas.Customer.required = ['id', 'email'];
    expect(contractDigest(changed)).not.toBe(contractDigest(customers));
  });
  it('keeps array order significant', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]));
  });
});

describe('validateOpenApi', () => {
  it('accepts a valid 3.1 document and lists operations', async () => {
    const r = await validateOpenApi(customers);
    expect(r).toEqual({
      ok: true,
      title: 'Customer API',
      openapi: '3.1.0',
      operations: [
        { method: 'GET', path: '/customers/{id}', operationId: 'getCustomer', summary: null },
      ],
    });
  });
  it('rejects external $ref (SSRF / non-reproducible snapshot)', async () => {
    const evil = structuredClone(customers) as Record<string, unknown>;
    (evil.components as { schemas: Record<string, unknown> }).schemas.Customer = {
      $ref: 'http://169.254.169.254/latest/meta-data',
    };
    const r = await validateOpenApi(evil);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/external \$ref not allowed/);
  });
  it('rejects Swagger 2.0, non-objects and broken documents', async () => {
    expect((await validateOpenApi({ swagger: '2.0' })).ok).toBe(false);
    expect((await validateOpenApi([])).ok).toBe(false);
    expect((await validateOpenApi({ openapi: '3.1.0', info: { title: 'x' }, paths: {} })).ok).toBe(
      false,
    );
  });
});
