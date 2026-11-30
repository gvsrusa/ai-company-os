import { z } from 'zod';
import {
  allowLoopbackIntegrationTargets,
  allowLoopbackModelEndpoints,
  spendLedgerTaskQueue,
  workerPoolsEnabled,
} from '@aicos/domain';
import {
  masterKeyringFromEnv,
  temporalTlsFromEnv,
  type MasterKeyring,
  type TemporalTls,
} from '@aicos/integrations';

const Schema = z.object({
  /** aicos_worker role: may only act on the run in a verified envelope (ADR-0023). */
  WORKER_DATABASE_URL: z.url(),
  TEMPORAL_ADDRESS: z.string().min(1).default('127.0.0.1:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('aicos'),
  TEMPORAL_TASK_QUEUE: z.string().min(1).default('agent-runs'),
  /** Spend-ledger task queue (ADR-0081); unset: TEMPORAL_TASK_QUEUE + '-ledger-v1'. */
  TEMPORAL_PLANNING_TASK_QUEUE: z.string().trim().min(1).optional(),
  TEMPORAL_LEDGER_TASK_QUEUE: z.string().min(1).optional(),
  WORKER_ENVELOPE_KEY: z.string().min(32),
  /**
   * app_runtime connection for the outbox relay (ADR-0036). The relay acts only as each tenant's
   * service principal under RLS. Unset: this worker does not relay events.
   */
  RELAY_DATABASE_URL: z.url().optional(),
  RELAY_INTERVAL_MS: z.coerce.number().int().min(100).max(60000).default(2000),
  OLLAMA_URL: z.url().default('http://127.0.0.1:11434'),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4002),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Secret store master keys (ADR-0047), the same setting as the API's. Unset: vault: refused. */
  SECRET_STORE_MASTER_KEY_REF: z.string().optional(),
});
export type WorkerEnv = z.infer<typeof Schema> & {
  /** The resolved spend-ledger queue this worker polls besides TEMPORAL_TASK_QUEUE (ADR-0081). */
  SPEND_LEDGER_TASK_QUEUE: string;
  /** ALLOW_LOOPBACK_MODEL_ENDPOINTS; default on only in development/test, unset = production (ADR-0034). */
  ALLOW_LOOPBACK_MODEL_ENDPOINTS: boolean;
  /** WORKER_POOLS_ENABLED; default on only in development/test, unset = production (ADR-0035). */
  WORKER_POOLS_ENABLED: boolean;
  /** ALLOW_LOOPBACK_INTEGRATION_TARGETS; default on only in development/test (ADR-0036). */
  ALLOW_LOOPBACK_INTEGRATION_TARGETS: boolean;
  /** TEMPORAL_TLS* (ADR-0035); null = plain connection. */
  TEMPORAL_TLS: TemporalTls | null;
  /** SECRET_STORE_MASTER_KEY_REF resolved at startup; null = vault: references are refused. */
  SECRET_STORE_KEYRING: MasterKeyring | null;
};

export function loadWorkerEnv(source: Record<string, string | undefined> = process.env): WorkerEnv {
  const r = Schema.safeParse(source);
  if (!r.success)
    throw new Error(
      `Invalid worker configuration:\n  ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ')}`,
    );
  if (
    r.data.WORKER_DATABASE_URL.includes('aicos_owner') ||
    r.data.WORKER_DATABASE_URL.includes('app_runtime')
  ) {
    throw new Error(
      'Invalid worker configuration: WORKER_DATABASE_URL must use the aicos_worker role',
    );
  }
  // Production (or an unset NODE_ENV) must relay events: a silent outbox backlog is a failure.
  const prodLike = !source.NODE_ENV || source.NODE_ENV === 'production';
  if (!r.data.RELAY_DATABASE_URL && prodLike)
    throw new Error(
      'Invalid worker configuration: RELAY_DATABASE_URL (app_runtime) is required when NODE_ENV is production or unset',
    );
  if (
    r.data.RELAY_DATABASE_URL &&
    (r.data.RELAY_DATABASE_URL.includes('aicos_owner') ||
      r.data.RELAY_DATABASE_URL.includes('aicos_worker'))
  ) {
    throw new Error(
      'Invalid worker configuration: RELAY_DATABASE_URL must use the app_runtime role',
    );
  }
  try {
    return {
      ...r.data,
      SPEND_LEDGER_TASK_QUEUE: spendLedgerTaskQueue(
        r.data.TEMPORAL_TASK_QUEUE,
        r.data.TEMPORAL_LEDGER_TASK_QUEUE,
        r.data.TEMPORAL_PLANNING_TASK_QUEUE,
      ),
      ALLOW_LOOPBACK_INTEGRATION_TARGETS: allowLoopbackIntegrationTargets(source),
      ALLOW_LOOPBACK_MODEL_ENDPOINTS: allowLoopbackModelEndpoints(source),
      WORKER_POOLS_ENABLED: workerPoolsEnabled(source),
      TEMPORAL_TLS: temporalTlsFromEnv(source),
      SECRET_STORE_KEYRING: masterKeyringFromEnv(source),
    };
  } catch (e) {
    throw new Error(`Invalid worker configuration:\n  ${(e as Error).message}`, { cause: e });
  }
}
