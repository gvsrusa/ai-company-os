import { createServer } from 'node:http';
import { NativeConnection, Worker } from '@temporalio/worker';
import { pino } from 'pino';
import { WorkerPoolHeartbeatResult } from './pool-heartbeat.js';
import { loadPrivateWorkerEnv, PRIVATE_WORKER_VERSION } from './private-env.js';
import { modelRegistry } from './models.js';
import { createPoolActivities } from './pool.js';
import { withTestModel } from './test-model.js';

/**
 * Private outbound-only worker (RUN-012, ADR-0035). Runs on customer infrastructure and opens
 * only outbound connections: Temporal (to poll its pool's task queue) and the control plane (to
 * heartbeat). It registers the pool activities only (no workflows), holds no database
 * credentials and no envelope key, and serves models and repositories with credentials from its
 * own environment.
 */
const env = loadPrivateWorkerEnv();
const log = pino({ level: env.LOG_LEVEL });

class PoolTokenRejected extends Error {}

async function heartbeat() {
  const res = await fetch(new URL('/v1/worker-pools/heartbeat', env.AICOS_API_URL), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${env.PRIVATE_POOL_TOKEN}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ version: PRIVATE_WORKER_VERSION }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (res.status === 401) throw new PoolTokenRejected('the pool token was rejected (revoked?)');
  if (!res.ok) throw new Error(`heartbeat failed with HTTP ${res.status}`);
  return WorkerPoolHeartbeatResult.parse(await res.json());
}

// PRIVATE_POOL_TOKEN check: the control plane must accept the token before anything is polled.
let pool;
try {
  pool = await heartbeat();
} catch (e) {
  log.fatal({ err: (e as Error).message }, 'private worker cannot start');
  process.exit(1);
}

const connection = await NativeConnection.connect({
  address: env.TEMPORAL_ADDRESS,
  tls: env.TLS,
});
const worker = await Worker.create({
  connection,
  namespace: env.TEMPORAL_NAMESPACE,
  taskQueue: pool.taskQueue,
  activities: createPoolActivities({
    tenantId: pool.tenantId,
    modelFor: withTestModel(
      env.AICOS_PRIVATE_POOL_TEST_MODEL,
      modelRegistry(env.OLLAMA_URL, {
        allowLoopbackEndpoints: env.ALLOW_LOOPBACK_MODEL_ENDPOINTS === 'true',
      }),
    ),
    log,
  }),
  maxConcurrentActivityTaskExecutions: 4,
  shutdownGraceTime: '10 seconds',
});

const beat = setInterval(() => {
  heartbeat().catch((e: unknown) => {
    if (e instanceof PoolTokenRejected) {
      log.error('pool token rejected; stopping');
      worker.shutdown();
    } else log.warn({ err: (e as Error).message }, 'heartbeat failed; will retry');
  });
}, env.HEARTBEAT_INTERVAL_SECONDS * 1000);

const health = createServer((req, res) => {
  const state = worker.getState();
  const status = req.url === '/health/live' ? (state === 'RUNNING' ? 200 : 503) : 404;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: state === 'RUNNING' ? 'ok' : state.toLowerCase() }));
}).listen(env.WORKER_HEALTH_PORT, '127.0.0.1');

log.info(
  {
    poolId: pool.poolId,
    taskQueue: pool.taskQueue,
    healthPort: env.WORKER_HEALTH_PORT,
    testModel: env.AICOS_PRIVATE_POOL_TEST_MODEL ? 'TEST-ONLY scripted model enabled' : undefined,
  },
  'private worker started',
);
process.on('SIGTERM', () => worker.shutdown());
process.on('SIGINT', () => worker.shutdown());
await worker.run();
clearInterval(beat);
health.close();
await connection.close();
log.info('private worker stopped');
