import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validate } from '@readme/openapi-parser';
import { API_ROUTES, buildOpenApi } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startNative, stopNative } from '../support/native-api.js';

let db: TestDatabase;
let api: Awaited<ReturnType<typeof startNative>>;
beforeAll(async () => {
  db = await createTestDatabase();
  api = await startNative(db.runtimeUrl);
});
afterAll(async () => {
  await stopNative(api?.child);
  await db.drop();
});

/** The router records the matched method and template even when a guard refuses the request.
 * A missing path or method is labeled unmatched. No credentials or existing record IDs are used. */
async function dispatchedRoutes() {
  for (const [method, template] of API_ROUTES) {
    const path = template.replace(/:\w+/g, '00000000-0000-4000-8000-000000000000');
    const response = await fetch(api.publicUrl + path, { method: method.toUpperCase() });
    await response.arrayBuffer();
  }
  const metrics = await fetch(api.managementUrl + '/metrics');
  expect(metrics.status).toBe(200);
  const labels = [
    ...(await metrics.text()).matchAll(/^http_requests_total\{route="([^"]+)",method="([^"]+)"/gm),
  ];
  return [
    ...new Set(
      labels
        .filter(([, path]) => path !== 'unmatched')
        .map(([, path, method]) => method!.toLowerCase() + ' ' + path),
    ),
  ].sort();
}

describe('OpenAPI contract (M1-15)', () => {
  const doc = buildOpenApi();

  it('is a valid OpenAPI 3.1 document', async () => {
    const r = await validate(structuredClone(doc) as never);
    expect(r.errors ?? []).toEqual([]);
    expect(r.valid).toBe(true);
    expect(doc.openapi).toBe('3.1.0');
  });

  it('dispatches every documented method and path through the Rust listener', async () => {
    const declared = API_ROUTES.map(([m, p]) => `${m} ${p}`).sort();
    expect(await dispatchedRoutes()).toEqual(declared);
    const documented = Object.entries(doc.paths ?? {})
      .flatMap(([p, item]) =>
        Object.keys(item as object)
          .filter((k) => ['get', 'post', 'patch', 'put', 'delete'].includes(k))
          .map((m) => `${m} ${p.replace(/\{(\w+)\}/g, ':$1')}`),
      )
      .sort();
    expect(documented).toEqual(declared);
  });

  it('every operation documents 401 unless public', () => {
    for (const [p, item] of Object.entries(doc.paths ?? {})) {
      for (const [m, op] of Object.entries(
        item as Record<string, { responses?: Record<string, unknown>; security?: unknown[] }>,
      )) {
        if (!op.responses) continue;
        if (Array.isArray(op.security) && op.security.length === 0) continue;
        expect(Object.keys(op.responses), `${m} ${p}`).toContain('401');
      }
    }
  });
});
