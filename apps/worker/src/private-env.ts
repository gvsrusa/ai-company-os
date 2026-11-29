import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { MAX_OUTPUT_TOKENS_PER_CALL } from '@aicos/agent-runtime';
import { isLoopbackEndpointUrl, POOL_TOKEN_PATTERN, TEST_RUNNERS } from '@aicos/domain';

/** Reported in every heartbeat (shown to the company as the pool's last version). */
export const PRIVATE_WORKER_VERSION = 'aicos-private-worker/1.2.0';

const Schema = z.object({
  /** One pool token (`aicos_pool_…`), shown once when the pool was created. */
  PRIVATE_POOL_TOKEN: z.string().regex(POOL_TOKEN_PATTERN, 'must be an aicos_pool_ token'),
  /** The control plane: heartbeats and pool jobs, outbound HTTPS only (ADR-0046). */
  AICOS_API_URL: z.url(),
  /** Jobs worked in parallel (one lease loop each). */
  POOL_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  OLLAMA_URL: z.url().default('http://127.0.0.1:11434'),
  WORKER_HEALTH_PORT: z.coerce.number().int().min(1).max(65535).default(4003),
  HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(60).default(30),
  /** On the customer's own host, local model servers are the point: on unless set to "false". */
  ALLOW_LOOPBACK_MODEL_ENDPOINTS: z.enum(['true', 'false']).default('true'),
  /**
   * TEST-ONLY: `scripted:<text>` serves the `test:scripted` route with a fixed answer so the
   * separate-process integration test is deterministic. Accepted only when NODE_ENV=test.
   */
  AICOS_PRIVATE_POOL_TEST_MODEL: z
    .string()
    .regex(/^scripted:.{1,500}$/s)
    .optional(),
  /**
   * Test runners this pool offers (ADR-0074), comma-separated; their pinned images must be
   * available to its Docker. A run whose repository profile names another runner gets no test
   * run and a draft pull request.
   */
  PRIVATE_POOL_TEST_RUNNERS: z
    .string()
    .default('node_test')
    .transform((v) => v.split(',').map((x) => x.trim()))
    .pipe(z.array(z.enum(TEST_RUNNERS)).min(1)),
  /**
   * Optional cap on one model call's output on this pool (ADR-0119). Each call is sent with the
   * smaller of it and the platform's remaining allowance for the run.
   */
  PRIVATE_POOL_MAX_OUTPUT_TOKENS: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_OUTPUT_TOKENS_PER_CALL)
    .optional(),
  /**
   * ADR-0167: a private directory (created 0700) where undelivered stop reports are kept across
   * restarts, scoped to this platform and pool. Default: ~/.aicos-private-worker/stop-reports.
   */
  PRIVATE_POOL_STATE_DIR: z
    .string()
    .min(1)
    .default(() => join(homedir(), '.aicos-private-worker', 'stop-reports')),
  /** Unset is treated as production (the strict rules apply). */
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});
export type PrivateWorkerEnv = z.infer<typeof Schema>;

/** Settings a private worker must never hold: it has no database and cannot sign envelopes. */
const FORBIDDEN = [
  'WORKER_DATABASE_URL',
  'DATABASE_URL',
  'DATABASE_OWNER_URL',
  'WORKER_ENVELOPE_KEY',
];

export function loadPrivateWorkerEnv(
  source: Record<string, string | undefined> = process.env,
): PrivateWorkerEnv {
  const held = FORBIDDEN.filter((k) => source[k]);
  if (held.length)
    throw new Error(
      `Invalid private worker configuration: ${held.join(', ')} must not be set (a private worker never receives database credentials or the envelope key)`,
    );
  const r = Schema.safeParse(source);
  if (!r.success)
    throw new Error(
      `Invalid private worker configuration:\n  ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ')}`,
    );
  const fail = (m: string) => new Error(`Invalid private worker configuration: ${m}`);
  const local = r.data.NODE_ENV === 'development' || r.data.NODE_ENV === 'test';
  if (r.data.AICOS_PRIVATE_POOL_TEST_MODEL && r.data.NODE_ENV !== 'test')
    throw fail('AICOS_PRIVATE_POOL_TEST_MODEL is test-only and accepted only when NODE_ENV=test');
  // Plain http only to this host, or in local development and tests.
  const api = r.data.AICOS_API_URL;
  if (!api.startsWith('https://') && !local && !isLoopbackEndpointUrl(api))
    throw fail('AICOS_API_URL must be https (plain http only for a loopback host)');
  // No Temporal connection exists any more (ADR-0046): the pool token over HTTPS is its only
  // credential towards the platform, and it is confined to the pool's own jobs.
  return r.data;
}
