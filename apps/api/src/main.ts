import { loadEnv } from './config/env.js';
import { createApp, defaultDeps } from './app.js';
import { createMgmtServer } from './health/mgmt-server.js';

const env = loadEnv();
const deps = defaultDeps(env);
const app = await createApp(deps);
await app.listen(env.API_PORT, '127.0.0.1');
const mgmt = createMgmtServer(deps.db).listen(env.MGMT_PORT, '127.0.0.1');
deps.log.info({ port: env.API_PORT, mgmtPort: env.MGMT_PORT }, 'api listening');

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  deps.log.info({ signal }, 'shutting down');
  mgmt.close();
  await app.close();
  await deps.db.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
