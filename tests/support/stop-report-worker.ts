import { pino } from 'pino';
import { createPoolClient } from '../../apps/worker/src/pool-client.js';
import { trackMutations } from '../../apps/worker/src/lease-mutations.js';
import type { PoolActivities } from '../../apps/worker/src/pool.js';
import { createStopReportStore } from '../../apps/worker/src/stop-report-store.js';

/**
 * TEST-ONLY separate private-worker process for ADR-0167 (so a test can SIGKILL it): the real
 * pool client and stop-report store, with a publish step that sends one provider write (as
 * acknowledged) and then hangs until its claim is lost. Prints `WROTE <jobId>` after the write.
 */
const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} is required`);
  return v;
};
const log = pino({ level: 'info' });
const activities = {
  poolPublish: async (_raw: unknown, signal: AbortSignal) => {
    trackMutations(signal, [{ method: 'commitToNewBranch', acknowledged: true }]);
    process.stdout.write('WROTE\n');
    await new Promise((_, rej) => signal.addEventListener('abort', () => rej(signal.reason)));
  },
} as unknown as PoolActivities;
const client = createPoolClient({
  apiUrl: env('API_URL'),
  token: env('POOL_TOKEN'),
  version: env('VERSION'),
  activities,
  log,
  concurrency: 1,
  waitSeconds: 1,
  renewEveryMs: 1_000,
  leaseSafetyMs: 1_000,
  stopReportRetryMs: 250,
  stopReportRetryMaxMs: 500,
  stopReports: createStopReportStore({
    dir: env('STATE_DIR'),
    platform: env('API_URL'),
    poolId: env('POOL_ID'),
    log,
  }),
});
await client.run();
