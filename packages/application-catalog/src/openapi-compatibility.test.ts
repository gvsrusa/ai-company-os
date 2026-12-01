import { describe, expect, it } from 'vitest';
import { validate } from '@readme/openapi-parser';
import { checkOpenApi } from '@aicos/backend-native';
import { summarizeOperations, validateOpenApi } from './openapi.js';

type ObjectMap = Record<string, unknown>;
const path = '/people/{id}';
const pointer = { $ref: '#/components/schemas/Person' };
function api(openapi: string, schemas: ObjectMap = { Person: { type: 'string' } }) {
  const get: ObjectMap = {
    operationId: 'person',
    parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
    responses: {
      '200': { description: 'ok', content: { 'application/json': { schema: pointer } } },
    },
  };
  const item: ObjectMap = { get };
  const components: ObjectMap = { schemas };
  const doc: ObjectMap = {
    openapi,
    info: { title: 'People', version: '1' },
    paths: { [path]: item },
    components,
  };
  return { doc, components, item, get };
}
async function compare(doc: ObjectMap, valid?: boolean) {
  const parser = await validate(
    structuredClone(doc) as never,
    {
      resolve: { external: false },
      validate: { errors: { colorize: false } },
    } as never,
  );
  if (valid !== undefined) expect(parser.valid).toBe(valid);
  const native = checkOpenApi(JSON.stringify(doc));
  const result = await validateOpenApi(doc);
  expect(JSON.parse(native)).toEqual(result);
  if (parser.valid)
    expect(result).toEqual({
      ok: true,
      title: 'People',
      openapi: doc.openapi,
      operations: summarizeOperations(doc),
    });
  else
    expect(result).toEqual({
      ok: false,
      errors: parser.errors?.slice(0, 20).map((e) => e.message),
    });
}

describe.each(['3.0.3', '3.1.0'])('native acceptance against the independent parser (%s)', (v) => {
  it.each(
    [
      [
        {
          url: 'https://{host}:{port}/api',
          variables: { host: { default: 'api.example.com' }, port: { default: '8443' } },
        },
      ],
      [
        { url: '/relative' },
        { url: '?version=2' },
        { url: '#label' },
        { url: '//other.example.com/' },
        { url: 'api.example.com/v1' },
      ],
      [{ url: '{runtimeProtocol}://example.com:{runtimePort}' }],
    ].map((s) => [s] as const),
  )('checks server templates at all three levels', async (servers) => {
    for (const loc of ['doc', 'item', 'get'] as const) {
      const d = api(v);
      d[loc].servers = servers;
      await compare(d.doc, true);
    }
  });
  it.each([
    ['basic', { type: 'http', scheme: 'basic' }],
    ['bearer', { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' }],
    ['key', { type: 'apiKey', name: 'key', in: 'header' }],
    [
      'oauth',
      {
        type: 'oauth2',
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://example.com/auth',
            tokenUrl: 'https://example.com/token',
            scopes: { 'people:read': 'Read people' },
          },
        },
      },
    ],
    ['oidc', { type: 'openIdConnect', openIdConnectUrl: 'https://example.com/discovery' }],
  ] as const)('accepts the %s scheme with security requirements', async (name, scheme) => {
    const d = api(v);
    d.components.securitySchemes = { [name]: scheme };
    d.doc.security = [{ [name]: name === 'oauth' ? ['people:read'] : [] }];
    d.get.security = [];
    await compare(d.doc, true);
  });
  it('accepts mutually recursive object and array schemas without expanding a cycle', async () => {
    const d = api(v, {
      Person: {
        type: 'object',
        properties: { children: { $ref: '#/components/schemas/Children' } },
      },
      Children: { type: 'array', items: pointer },
    });
    await compare(d.doc, true);
  });
  it('preserves parser diagnostics for invalid servers, schemes and dangling references', async () => {
    const invalid = api(v);
    invalid.item.servers = [
      { url: 'https://{host}/', variables: { host: { default: 'bad host' } } },
    ];
    await compare(invalid.doc, false);
    const bad = api(v);
    bad.components.securitySchemes = { broken: { type: 'oauth2', flows: {} } };
    await compare(bad.doc, false);
    await compare(api(v, { Person: { $ref: '#/components/schemas/Missing' } }).doc, false);
  });
});
describe('OpenAPI 3.1 schema resource scope', () => {
  it('checks a local pointer inside an explicitly identified schema resource', async () => {
    const d = api('3.1.0', {
      Person: {
        $id: 'https://example.com/person',
        type: 'object',
        $defs: { Name: { type: 'string' } },
        properties: { name: { $ref: '#/$defs/Name' } },
      },
    });
    await compare(d.doc, true);
  });
  it('accepts a recursive anchor local to its schema resource', async () => {
    const d = api('3.1.0', {
      Person: {
        $id: 'urn:acme:person',
        $anchor: 'person',
        type: 'object',
        properties: { child: { $ref: '#person' } },
      },
    });
    await compare(d.doc, true);
  });
  it('retains a recursive dynamic reference in an embedded JSON Schema payload', async () => {
    const d = api('3.1.0', {
      Person: {
        $dynamicAnchor: 'person',
        type: 'object',
        properties: { child: { $dynamicRef: '#person' } },
      },
    });
    await compare(d.doc, true);
  });
  it('returns the same native diagnostic for an empty API or a duplicate operation', async () => {
    const d = api('3.1.0');
    d.item.post = d.get;
    await compare(d.doc, false);
    d.doc.paths = {};
    delete d.doc.components;
    await compare(d.doc, false);
  });
  it('preserves code-frame diagnostics for an invalid document and accepts nested resource IDs', async () => {
    const d = api('3.1.0');
    d.doc.info = { title: 'People' };
    await compare(d.doc, false);
    const nested = api('3.1.0', {
      Person: {
        $id: 'urn:acme:outer',
        type: 'object',
        properties: { child: { $id: 'urn:acme:inner', type: 'string' } },
      },
    });
    await compare(nested.doc, true);
  });
  it('preserves the response array items diagnostic for empty or falsy items', async () => {
    for (const items of [false, null, 0, '']) {
      const d = api('3.1.0', { Person: { type: 'array', items } });
      await compare(d.doc, false);
    }
  });
  it('accepts mutual TLS', async () => {
    const d = api('3.1.0');
    d.components.securitySchemes = { cert: { type: 'mutualTLS' } };
    await compare(d.doc, true);
  });
});

describe.each(['3.0.3', '3.1.0'])('independent structural and reference regressions (%s)', (v) => {
  it('matches complete diagnostics for malformed fields and simultaneous errors', async () => {
    const sites = [
      'info',
      'components',
      'parameters',
      'responses',
      'security',
      'servers',
      'operationId',
      'requestBody',
      'summary',
      'deprecated',
      'tags',
    ];
    for (const field of sites) {
      for (const bad of [null, 5, '', true, [], { extra: ['x'] }]) {
        const d = api(v);
        const object = ['info', 'components'].includes(field) ? d.doc : d.get;
        object[field] = bad;
        await compare(d.doc);
        d.get.externalDocs = { description: false };
        await compare(d.doc);
      }
    }
  });
  it('preserves the full encoded pointer when any percent escape is invalid UTF-8', async () => {
    for (const key of ['hello/world', 'two words', 'tilde~', '📁', 'é']) {
      const d = api(v);
      d.components.schemas = { Person: { $ref: '#/components/schemas/' + key + '%FF' } };
      await compare(d.doc, false);
    }
  });
  it('checks both branches of a shared schema graph without expanding every path', async () => {
    const schemas: ObjectMap = { Leaf: { type: 'string' } };
    let previous = 'Leaf';
    for (let level = 0; level < 17; level++) {
      const edge = { $ref: '#/components/schemas/' + previous };
      previous = 'Level' + level;
      schemas[previous] = { type: 'object', properties: { left: edge, right: { ...edge } } };
    }
    schemas.Person = { $ref: '#/components/schemas/' + previous };
    await compare(api(v, schemas).doc, true);
    schemas.Leaf = { $ref: '#/components/schemas/Missing' };
    await compare(api(v, schemas).doc, false);
  }, 30_000);
});
