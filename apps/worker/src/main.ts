import { createServer } from 'node:http';
import { pino } from 'pino';
import { createDb } from '@aicos/database';
import { loadWorkerEnv } from './env.js';
import { modelRegistry } from './models.js';
import { createWorker } from './worker.js';
import { createOutboxRelay } from './relay.js';

const env = loadWorkerEnv();
const log = pino({ level: env.LOG_LEVEL });
const db = createDb(env.WORKER_DATABASE_URL, {
  max: 8,
  onIdleError: (e) => log.warn({ err: e }, 'database connection dropped while idle'),
});
const { worker, connection } = await createWorker({
  address: env.TEMPORAL_ADDRESS,
  namespace: env.TEMPORAL_NAMESPACE,
  taskQueue: env.TEMPORAL_TASK_QUEUE,
  ledgerTaskQueue: env.SPEND_LEDGER_TASK_QUEUE,
  ...(env.TEMPORAL_PLANNING_TASK_QUEUE
    ? { planningTaskQueue: env.TEMPORAL_PLANNING_TASK_QUEUE }
    : {}),
  tls: env.TEMPORAL_TLS,
  deps: {
    db,
    envelopeKey: env.WORKER_ENVELOPE_KEY,
    modelFor: modelRegistry(env.OLLAMA_URL, {
      allowLoopbackEndpoints: env.ALLOW_LOOPBACK_MODEL_ENDPOINTS,
    }),
    log,
    poolsEnabled: env.WORKER_POOLS_ENABLED,
    loopbackIntegrations: env.ALLOW_LOOPBACK_INTEGRATION_TARGETS,
    secretKeyring: env.SECRET_STORE_KEYRING,
  },
});

// Outbox relay (ADR-0036): only when this worker is given an app_runtime connection for it.
const relayDb = env.RELAY_DATABASE_URL
  ? createDb(env.RELAY_DATABASE_URL, {
      max: 4,
      onIdleError: (e) => log.warn({ err: e }, 'relay database connection dropped while idle'),
    })
  : null;
const relay = relayDb
  ? createOutboxRelay({
      db: relayDb,
      log,
      loopbackTargets: env.ALLOW_LOOPBACK_INTEGRATION_TARGETS,
      intervalMs: env.RELAY_INTERVAL_MS,
      keyring: env.SECRET_STORE_KEYRING,
    }).start()
  : null;
if (!relay)
  log.warn('outbox relay disabled (RELAY_DATABASE_URL is not set): events are not delivered');

// Liveness for orchestrators and local tooling: 200 only while the worker is polling.
const health = createServer((req, res) => {
  const state = worker.getState();
  const status = req.url === '/health/live' ? (state === 'RUNNING' ? 200 : 503) : 404;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: state === 'RUNNING' ? 'ok' : state.toLowerCase() }));
}).listen(env.WORKER_HEALTH_PORT, '127.0.0.1');

log.info(
  {
    taskQueues: worker.taskQueues,
    namespace: env.TEMPORAL_NAMESPACE,
    healthPort: env.WORKER_HEALTH_PORT,
  },
  'worker started',
);
process.on('SIGTERM', () => worker.shutdown());
process.on('SIGINT', () => worker.shutdown());
await worker.run();
await relay?.stop();
await relayDb?.destroy();
health.close();
await connection.close();
await db.destroy();
log.info('worker stopped');
