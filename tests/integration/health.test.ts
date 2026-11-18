import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createDb } from '@aicos/database';
import { createMgmtServer } from '../../apps/api/src/health/mgmt-server.js';
import { createTestDatabase, type TestDatabase } from '../support/db.js';

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => db.drop());

async function probe(server: Server, path: string): Promise<{ status: number; body: unknown }> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}${path}`);
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise((r) => server.close(r));
  }
}

describe('management readiness (M1-09)', () => {
  it('ready → 200 when the database answers', async () => {
    const k = createDb(db.runtimeUrl, { max: 1 });
    expect(await probe(createMgmtServer(k), '/health/ready')).toEqual({
      status: 200,
      body: { status: 'ready' },
    });
    await k.destroy();
  });
  it('ready → 503 without detail when the database is unreachable', async () => {
    const k = createDb('postgres://app_runtime:x@127.0.0.1:1/none', { max: 1 });
    expect(await probe(createMgmtServer(k, 1000), '/health/ready')).toEqual({
      status: 503,
      body: { status: 'not_ready' },
    });
    await k.destroy();
  });
  it('unknown management paths → 404', async () => {
    const k = createDb(db.runtimeUrl, { max: 1 });
    expect((await probe(createMgmtServer(k), '/metrics')).status).toBe(404);
    await k.destroy();
  });
});
