import { loadEnv } from './config/env.js';
import { createApp, defaultDeps } from './app.js';
import { createMgmtServer } from './health/mgmt-server.js';
import { ReconciliationScheduler } from './operations/reconciliation.scheduler.js';
import { TrackerSyncScheduler } from './trackers/tracker-sync.scheduler.js';
import { PushSender } from './notifications/push.sender.js';
import { PlanDraftReconciler, runNativePlanReconcile } from './planning/plan-draft.reconciler.js';
import { PlanDispatchReconciler } from './planning/plan-dispatch.reconciler.js';
import { RunDispatchReconciler } from './runtime/run-dispatch.reconciler.js';
import {
  runNativeCancelReconcile,
  runNativeDispatchReconcile,
} from './operations/native-reconcile.js';
import { RunCancelReconciler } from './runtime/run-cancel.reconciler.js';
import { RunOutcomeReconciler } from './runtime/run-outcome.reconciler.js';
import { DeploymentStatusReconciler } from './releases/deployment-status.reconciler.js';

const env = loadEnv();
const deps = defaultDeps(env);
const app = await createApp(deps);
await app.listen(env.API_PORT, '127.0.0.1');
const mgmt = createMgmtServer(deps.db, deps.metrics ? { metrics: deps.metrics } : {}).listen(
  env.MGMT_PORT,
  '127.0.0.1',
);
deps.log.info({ port: env.API_PORT, mgmtPort: env.MGMT_PORT }, 'api listening');
if (!env.SECRET_STORE_KEYRING)
  deps.log.warn('secret store disabled (SECRET_STORE_MASTER_KEY_REF is not set): vault: refused');
// Scheduled reconciliation (ADR-0037): leased claims, so running it in every API process is safe.
const scheduler =
  env.RECONCILIATION_SCHEDULER === 'true'
    ? app.get(ReconciliationScheduler).start(env.RECONCILIATION_POLL_MS)
    : null;
if (!scheduler) deps.log.warn('reconciliation scheduler disabled (RECONCILIATION_SCHEDULER=false)');
// Scheduled tracker sync (ADR-0042): leased claims, safe in every API process.
const trackerSync =
  env.TRACKER_SYNC_SCHEDULER === 'true'
    ? app.get(TrackerSyncScheduler).start(env.TRACKER_SYNC_POLL_MS)
    : null;
if (!trackerSync) deps.log.warn('tracker sync scheduler disabled (TRACKER_SYNC_SCHEDULER=false)');
// Browser push sender (ADR-0058): leased claims, safe in every API process.
const pushSender = env.PUSH_SENDER === 'true' ? app.get(PushSender).start(env.PUSH_POLL_MS) : null;
// Stranded plan drafts (ADR-0062): leased claims, safe in every API process.
const planDrafts = app.get(PlanDraftReconciler);
const negotiation =
  new URL(env.DATABASE_URL).searchParams.getAll('sslnegotiation').at(-1) ??
  process.env.PGSSLNEGOTIATION;
const planReconciler = planDrafts.start(
  60_000,
  negotiation === 'direct'
    ? () => planDrafts.runOnce()
    : () =>
        runNativePlanReconcile(
          env.DATABASE_URL,
          env.TEMPORAL_ADDRESS,
          env.TEMPORAL_NAMESPACE,
          deps.log,
        ),
);
// Committed runs whose hand-off never finished (ADR-0065): leased claims, safe in every process.
const dispatches = app.get(RunDispatchReconciler);
const dispatchReconciler = dispatches.start(
  30_000,
  negotiation === 'direct'
    ? () => dispatches.runOnce()
    : () => runNativeDispatchReconcile(env, deps.log),
);
// Cancellations not yet delivered to their workflow (ADR-0092): leased claims, every process.
const cancellations = app.get(RunCancelReconciler);
const cancelReconciler = cancellations.start(
  15_000,
  negotiation === 'direct'
    ? () => cancellations.runOnce()
    : () =>
        runNativeCancelReconcile(
          env.DATABASE_URL,
          env.TEMPORAL_ADDRESS,
          env.TEMPORAL_NAMESPACE,
          deps.log,
        ),
);
// Dispatched runs whose workflow ended without an outcome (ADR-0093): leased claims.
const outcomeReconciler = app.get(RunOutcomeReconciler).start(60_000);
// Plan drafts whose hand-off never finished (ADR-0086): leased claims, safe in every process.
const planDispatches = app.get(PlanDispatchReconciler);
const planDispatchReconciler = planDispatches.start(
  30_000,
  negotiation === 'direct'
    ? () => planDispatches.runOnce()
    : () => runNativeDispatchReconcile(env, deps.log, 'plan'),
);
// GitHub deployments finished from deliveries and catch-up reads (ADR-0089): leased claims.
const deploymentStatus = app.get(DeploymentStatusReconciler).start(15_000);
if (!env.VAPID) deps.log.warn('browser push disabled (VAPID_PUBLIC_KEY etc. are not set)');

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  deps.log.info({ signal }, 'shutting down');
  mgmt.close();
  await scheduler?.stop();
  await trackerSync?.stop();
  await pushSender?.stop();
  await planReconciler.stop();
  await dispatchReconciler.stop();
  await cancelReconciler.stop();
  await outcomeReconciler.stop();
  await planDispatchReconciler.stop();
  await deploymentStatus.stop();
  await app.close();
  await deps.db.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
