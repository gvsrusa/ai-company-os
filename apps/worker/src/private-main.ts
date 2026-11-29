import { createServer } from 'node:http';
import { pino } from 'pino';
import { WorkerPoolHeartbeatResult } from './pool-heartbeat.js';
import { loadPrivateWorkerEnv, PRIVATE_WORKER_VERSION } from './private-env.js';
import { modelRegistry } from './models.js';
import { createPoolActivities } from './pool.js';
import { createPoolClient, POOL_DRAIN_MS, PoolTokenRejected } from './pool-client.js';
import { createStopReportStore } from './stop-report-store.js';
import { withTestModel } from './test-model.js';

/**
 * Private outbound-only worker (RUN-012, ADR-0035, ADR-0046). Runs on customer infrastructure
 * and opens only outbound HTTPS requests to the control plane, authenticated by its pool token:
 * heartbeats, and leasing and answering its own pool's jobs. It has no Temporal connection, no
 * database credentials and no envelope key, and serves models and repositories with credentials
 * from its own environment.
 */
const env = loadPrivateWorkerEnv();
const log = pino({ level: env.LOG_LEVEL });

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

// PRIVATE_POOL_TOKEN check: the control plane must accept the token before anything is leased.
let pool;
try {
  pool = await heartbeat();
} catch (e) {
  log.fatal({ err: (e as Error).message }, 'private worker cannot start');
  process.exit(1);
}

const client = createPoolClient({
  apiUrl: env.AICOS_API_URL,
  token: env.PRIVATE_POOL_TOKEN,
  version: PRIVATE_WORKER_VERSION,
  concurrency: env.POOL_CONCURRENCY,
  log,
  // ADR-0167: stop reports survive a restart (this platform and pool only).
  stopReports: createStopReportStore({
    dir: env.PRIVATE_POOL_STATE_DIR,
    platform: env.AICOS_API_URL,
    poolId: pool.poolId,
    log,
  }),
  activities: createPoolActivities({
    tenantId: pool.tenantId,
    modelFor: withTestModel(
      env.AICOS_PRIVATE_POOL_TEST_MODEL,
      modelRegistry(env.OLLAMA_URL, {
        allowLoopbackEndpoints: env.ALLOW_LOOPBACK_MODEL_ENDPOINTS === 'true',
      }),
    ),
    log,
    testRunners: env.PRIVATE_POOL_TEST_RUNNERS,
    ...(env.PRIVATE_POOL_MAX_OUTPUT_TOKENS === undefined
      ? {}
      : { maxOutputTokens: env.PRIVATE_POOL_MAX_OUTPUT_TOKENS }),
  }),
});

const beat = setInterval(() => {
  heartbeat().catch((e: unknown) => {
    if (e instanceof PoolTokenRejected) {
      log.error('pool token rejected; stopping');
      client.stop();
    } else log.warn({ err: (e as Error).message }, 'heartbeat failed; will retry');
  });
}, env.HEARTBEAT_INTERVAL_SECONDS * 1000);

const health = createServer((req, res) => {
  const running = !client.stopped;
  const status = req.url === '/health/live' ? (running ? 200 : 503) : 404;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ status: running ? 'ok' : 'stopping' }));
}).listen(env.WORKER_HEALTH_PORT, '127.0.0.1');

log.info(
  {
    poolId: pool.poolId,
    healthPort: env.WORKER_HEALTH_PORT,
    concurrency: env.POOL_CONCURRENCY,
    testModel: env.AICOS_PRIVATE_POOL_TEST_MODEL ? 'TEST-ONLY scripted model enabled' : undefined,
  },
  'private worker started',
);
// Graceful stop: lease nothing new; in-flight jobs get a few seconds to answer. A second signal
// abandons them and exits at once.
let signals = 0;
const onSignal = (signal: string) => {
  signals += 1;
  if (signals > 1) {
    log.warn({ signal }, 'second stop signal; abandoning in-flight jobs');
    client.stop();
    process.exit(1);
  }
  log.info({ signal, drainMs: POOL_DRAIN_MS }, 'stopping; draining in-flight jobs');
  client.stop(POOL_DRAIN_MS);
};
process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT', () => onSignal('SIGINT'));
const ended = await client.run();
if (ended === 'rejected') log.error('pool token rejected; stopping');
clearInterval(beat);
health.close();
log.info('private worker stopped');
