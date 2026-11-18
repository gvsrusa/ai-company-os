import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validate } from '@readme/openapi-parser';
import { API_ROUTES, buildOpenApi } from '@aicos/contracts';
import { createTestDatabase, type TestDatabase } from '../support/db.js';
import { startApi, type TestApi } from '../support/api.js';

let db: TestDatabase;
let api: TestApi;
beforeAll(async () => {
  db = await createTestDatabase();
  api = await startApi(db);
});
afterAll(async () => {
  await api.close();
  await db.drop();
});

/** Every route Express actually registered (method + path). */
function registeredRoutes(): string[] {
  const router = (
    api.app.getHttpAdapter().getInstance() as {
      router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
    }
  ).router;
  return router.stack
    .filter((l) => l.route)
    .flatMap((l) => Object.keys(l.route!.methods).map((m) => `${m} ${l.route!.path}`))
    .sort();
}

describe('OpenAPI contract (M1-15)', () => {
  const doc = buildOpenApi();

  it('is a valid OpenAPI 3.1 document', async () => {
    const r = await validate(structuredClone(doc) as never);
    expect(r.errors ?? []).toEqual([]);
    expect(r.valid).toBe(true);
    expect(doc.openapi).toBe('3.1.0');
  });

  it('documents exactly the routes the API serves', () => {
    const declared = API_ROUTES.map(([m, p]) => `${m} ${p}`).sort();
    expect(registeredRoutes()).toEqual(declared);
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
