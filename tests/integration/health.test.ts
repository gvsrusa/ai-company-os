import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
  await db?.drop();
});

async function probe(url: string, path: string) {
  const res = await fetch(url + path);
  return { status: res.status, body: await res.json() };
}

describe('management readiness (M1-09)', () => {
  it('ready → 200 when the database answers', async () => {
    expect(await probe(api.managementUrl, '/health/ready')).toEqual({
      status: 200,
      body: { status: 'ready' },
    });
  });
  it('ready → 503 without detail when the database is unreachable', async () => {
    const offline = await startNative('postgres://app_runtime:x@127.0.0.1:1/none');
    try {
      expect(await probe(offline.managementUrl, '/health/ready')).toEqual({
        status: 503,
        body: { status: 'not_ready' },
      });
    } finally {
      await stopNative(offline.child);
    }
  });
  it('unknown management paths → 404', async () => {
    expect(await probe(api.managementUrl, '/unknown')).toEqual({
      status: 404,
      body: { status: 'not_found' },
    });
  });
});
