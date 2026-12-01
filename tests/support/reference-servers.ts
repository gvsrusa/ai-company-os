/** Access to the former API for tests comparing responses and persisted records across runtimes. */
import type { AddressInfo } from 'node:net';
import { createMgmtServer } from '../reference-api/src/health/mgmt-server.js';
import { closeRenderer } from '../reference-api/src/design/renderer.js';
import type { TestApi } from './api.js';

export { closeRenderer as closeReferenceRenderer };

export async function referenceManagement(api: TestApi) {
  const server = createMgmtServer(api.deps.db, { metrics: api.deps.metrics! });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
