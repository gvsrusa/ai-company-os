import { z } from 'zod';
import { allowLoopbackModelEndpoints } from '@aicos/domain';

const Schema = z.object({
  /** aicos_worker role: may only act on the run in a verified envelope (ADR-0023). */
  WORKER_DATABASE_URL: z.url(),
  TEMPORAL_ADDRESS: z.string().min(1).default('127.0.0.1:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('aicos'),
  TEMPORAL_TASK_QUEUE: z.string().min(1).default('agent-runs'),
  WORKER_ENVELOPE_KEY: z.string().min(32),
  OLLAMA_URL: z.url().default('http://127.0.0.1:11434'),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4002),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});
export type WorkerEnv = z.infer<typeof Schema> & {
  /** ALLOW_LOOPBACK_MODEL_ENDPOINTS; default on outside production (ADR-0034). */
  ALLOW_LOOPBACK_MODEL_ENDPOINTS: boolean;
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
  let allowLoopback: boolean;
  try {
    allowLoopback = allowLoopbackModelEndpoints(source);
  } catch (e) {
    throw new Error(`Invalid worker configuration:\n  ${(e as Error).message}`, { cause: e });
  }
  return { ...r.data, ALLOW_LOOPBACK_MODEL_ENDPOINTS: allowLoopback };
}
