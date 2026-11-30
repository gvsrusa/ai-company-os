import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Logger } from 'pino';
import type { PlanReconcilePass } from '../planning/plan-draft.reconciler.js';
import type { CancelReconcilePass } from '../runtime/run-cancel.reconciler.js';

const execute = promisify(execFile);
const manifest = fileURLToPath(new URL('../../../../Cargo.toml', import.meta.url));

type Service = [
  databaseUrl: string,
  temporalAddress: string,
  temporalNamespace: string,
  log?: Logger,
];

async function batch<T>(
  bin: string | undefined,
  name: string,
  args: string[],
  [databaseUrl, temporalAddress, temporalNamespace, log]: Service,
): Promise<T> {
  const { stdout, stderr } = await execute(
    bin || 'cargo',
    bin
      ? args
      : ['run', '--locked', '--quiet', '--manifest-path', manifest, '--bin', name, '--', ...args],
    {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        TEMPORAL_ADDRESS: temporalAddress,
        TEMPORAL_NAMESPACE: temporalNamespace,
      },
    },
  );
  if (stderr.trim())
    log?.warn({ detail: stderr.trim(), name }, 'native reconciliation diagnostics');
  return JSON.parse(stdout) as T;
}

export function runNativePlanReconcile(...service: Service) {
  return batch<PlanReconcilePass>(
    process.env.AICOS_PLAN_RECONCILER_BIN,
    'aicos-reconcile-plans',
    [],
    service,
  );
}

export function runNativeCancelReconcile(...service: Service) {
  return batch<CancelReconcilePass>(
    process.env.AICOS_API_BIN,
    'aicos-api',
    ['reconcile-cancellations'],
    service,
  );
}
