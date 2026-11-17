import { z } from 'zod';
import { isLoopbackEndpointUrl, POOL_TOKEN_PATTERN } from '@aicos/domain';
import { temporalTlsFromEnv, type TemporalTls } from '@aicos/integrations';

/** Reported in every heartbeat (shown to the company as the pool's last version). */
export const PRIVATE_WORKER_VERSION = 'aicos-private-worker/0.1.0';

const Schema = z.object({
  /** One pool token (`aicos_pool_…`), shown once when the pool was created. */
  PRIVATE_POOL_TOKEN: z.string().regex(POOL_TOKEN_PATTERN, 'must be an aicos_pool_ token'),
  /** The control plane, for heartbeats only (outbound HTTPS). */
  AICOS_API_URL: z.url(),
  TEMPORAL_ADDRESS: z.string().min(1).default('127.0.0.1:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('aicos'),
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
  /** Unset is treated as production (the strict rules apply). */
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  TEMPORAL_TLS: z.enum(['true', 'false']).optional(),
  TEMPORAL_TLS_CA: z.string().min(1).optional(),
  TEMPORAL_TLS_CERT: z.string().min(1).optional(),
  TEMPORAL_TLS_KEY: z.string().min(1).optional(),
  TEMPORAL_TLS_SERVER_NAME: z.string().min(1).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});
export type PrivateWorkerEnv = z.infer<typeof Schema> & { TLS: TemporalTls | null };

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
  let tls: TemporalTls | null;
  try {
    tls = temporalTlsFromEnv(r.data);
  } catch (e) {
    throw fail((e as Error).message);
  }
  // Outside development and tests, a pool must authenticate to Temporal with its own client
  // certificate (mTLS) so the Temporal authorizer can confine it to its queue (ADR-0035).
  if (!local && !tls?.clientCertPair)
    throw fail(
      'Temporal mTLS is required: set TEMPORAL_TLS_CERT and TEMPORAL_TLS_KEY (and TEMPORAL_TLS_CA if the server certificate is private)',
    );
  return { ...r.data, TLS: tls };
}
