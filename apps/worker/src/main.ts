import { pino } from 'pino';
import { createDb } from '@aicos/database';
import { loadWorkerEnv } from './env.js';
import { modelRegistry } from './models.js';
import { createWorker } from './worker.js';

const env = loadWorkerEnv();
const log = pino({ level: env.LOG_LEVEL });
const db = createDb(env.WORKER_DATABASE_URL, { max: 8 });
const { worker, connection } = await createWorker({
  address: env.TEMPORAL_ADDRESS,
  namespace: env.TEMPORAL_NAMESPACE,
  taskQueue: env.TEMPORAL_TASK_QUEUE,
  deps: { db, envelopeKey: env.WORKER_ENVELOPE_KEY, modelFor: modelRegistry(env.OLLAMA_URL), log },
});
log.info(
  { taskQueue: env.TEMPORAL_TASK_QUEUE, namespace: env.TEMPORAL_NAMESPACE },
  'worker started',
);
process.on('SIGTERM', () => worker.shutdown());
process.on('SIGINT', () => worker.shutdown());
await worker.run();
await connection.close();
await db.destroy();
log.info('worker stopped');
