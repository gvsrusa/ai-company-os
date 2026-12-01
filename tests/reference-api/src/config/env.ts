import { z } from 'zod';
import { masterKeyringFromEnv, temporalTlsFromEnv, type MasterKeyring } from '@aicos/integrations';
import {
  allowLocalGitRepositories,
  allowLoopbackIntegrationTargets,
  allowLoopbackModelEndpoints,
  spendLedgerTaskQueue,
  workerPoolsEnabled,
} from '@aicos/domain';
import { loadVapid, type Vapid } from '../notifications/web-push.js';

const url = z.url();
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  MGMT_PORT: z.coerce.number().int().min(1).max(65535).default(4001),
  /** Runtime role connection (app_runtime). Never the owner/migration role. */
  DATABASE_URL: url,
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  OIDC_ISSUER: url,
  OIDC_AUDIENCE: z.string().min(1),
  /** May differ from the issuer host for container back-channel access (ADR-0004). */
  OIDC_JWKS_URL: url,
  /** Integrity key for pagination cursors; at least 32 bytes. */
  CURSOR_HMAC_KEY: z.string().min(32, 'must be at least 32 characters'),
  TEMPORAL_ADDRESS: z.string().min(1).default('127.0.0.1:7233'),
  TEMPORAL_NAMESPACE: z.string().min(1).default('aicos'),
  TEMPORAL_TASK_QUEUE: z.string().min(1).default('agent-runs'),
  /**
   * Queue of work that must reserve every paid model call (ADR-0081); only spend-ledger workers
   * poll it. Unset: TEMPORAL_TASK_QUEUE + '-ledger-v1' (the worker derives the same name).
   */
  TEMPORAL_PLANNING_TASK_QUEUE: z.string().trim().min(1).optional(),
  TEMPORAL_LEDGER_TASK_QUEUE: z.string().min(1).optional(),
  /** Temporal TLS/mTLS (ADR-0035): PEM text or a file path; see temporalTlsFromEnv. */
  TEMPORAL_TLS: z.enum(['true', 'false']).optional(),
  TEMPORAL_TLS_CA: z.string().min(1).optional(),
  TEMPORAL_TLS_CERT: z.string().min(1).optional(),
  TEMPORAL_TLS_KEY: z.string().min(1).optional(),
  TEMPORAL_TLS_SERVER_NAME: z.string().min(1).optional(),
  /**
   * Private worker pools (ADR-0035, ADR-0046): an operator switch. Unset: on only when the raw NODE_ENV is development or
   * test (see POOLS_ENABLED below), off otherwise, including when NODE_ENV is unset.
   */
  WORKER_POOLS_ENABLED: z.enum(['true', 'false']).optional(),
  /**
   * Pool requests (heartbeat, lease, renew, result, fail; ADR-0046) per client IP per minute,
   * consumed first by every request (malformed and unknown tokens included). High enough for
   * many pools behind one NAT or load balancer.
   */
  POOL_HEARTBEAT_IP_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(100000).default(600),
  /**
   * Signal webhook deliveries per client IP per minute, consumed before any lookup or signature
   * check (unknown sources and bad signatures included).
   */
  SIGNAL_WEBHOOK_IP_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(100000).default(600),
  /**
   * Heartbeats per pool per minute, and separately leases per pool per minute, counted only
   * after the token matched an active pool.
   */
  POOL_HEARTBEAT_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(10000).default(120),
  /** Signs work envelopes for the worker (ADR-0023); must match the worker's key. */
  WORKER_ENVELOPE_KEY: z.string().min(32, 'must be at least 32 characters'),
  /** Self-serve tenant creations allowed per user per minute (abuse control). */
  TENANT_CREATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(1000).default(10),
  /** Secret reference (env:NAME) to the PKCS#8 EC P-256 key that signs service tokens (LIF-007). */
  SERVICE_TOKEN_SIGNING_KEY_REF: z
    .string()
    .regex(/^env:[A-Z0-9_]+$/)
    .default('env:SERVICE_TOKEN_SIGNING_KEY'),
  SERVICE_TOKEN_ISSUER: z.string().min(1).default('aicos'),
  /**
   * Tenant secret store master keys (ADR-0047): `env:NAME` (version 1) or `1=env:OLD,2=env:NEW`
   * (highest = current); each variable holds 32 random bytes in base64. Unset: the store is
   * off and `vault:` references are refused (503 not_ready); there is no plaintext fallback.
   */
  SECRET_STORE_MASTER_KEY_REF: z.string().optional(),
  /**
   * Whether tenants may register loopback model endpoints (ADR-0034). Unset: on only when the
   * raw NODE_ENV is development or test (see LOOPBACK_MODELS), off otherwise, including unset.
   */
  ALLOW_LOOPBACK_MODEL_ENDPOINTS: z.enum(['true', 'false']).optional(),
  /**
   * Whether integrations (connections an owner marked allowPrivateNetwork, event subscription
   * targets) may reach loopback/private addresses (ADR-0036). Unset: on only when the raw
   * NODE_ENV is development or test.
   */
  ALLOW_LOOPBACK_INTEGRATION_TARGETS: z.enum(['true', 'false']).optional(),
  /**
   * Whether tenants may register file:// repositories read by the local git adapter (ADR-0037).
   * Unset: on only when the raw NODE_ENV is development or test. Always confined to LOCAL_GIT_ROOT.
   */
  ALLOW_LOCAL_GIT_REPOSITORIES: z.enum(['true', 'false']).optional(),
  /** The only directory local git repositories are read from (<root>/<owner>/<name>). */
  LOCAL_GIT_ROOT: z
    .string()
    .regex(/^\/[^\0]*$/, 'must be an absolute path')
    .optional(),
  /**
   * Scheduled reconciliation loop in this API process (ADR-0037). Unset: on. Each pass claims due
   * schedules with a lease, so several API processes never run one schedule twice.
   */
  RECONCILIATION_SCHEDULER: z.enum(['true', 'false']).default('true'),
  RECONCILIATION_POLL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  /**
   * Scheduled tracker sync in this API process (ADR-0042 amendment). Unset: on. Each pass claims
   * flagged links with a lease, so several API processes never sync one link twice at once.
   */
  TRACKER_SYNC_SCHEDULER: z.enum(['true', 'false']).default('true'),
  TRACKER_SYNC_POLL_MS: z.coerce.number().int().min(1000).max(3_600_000).default(60_000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /**
   * Browser push (ADR-0058): the VAPID key pair in base64url (65-byte public point, 32-byte
   * private scalar; the runbook shows how to generate one) and a mailto:/https: contact. All
   * three or none; none = push is off.
   */
  VAPID_PUBLIC_KEY: z.string().min(1).optional(),
  VAPID_PRIVATE_KEY: z.string().min(1).optional(),
  VAPID_SUBJECT: z.string().min(1).optional(),
  /** The push sender loop (ADR-0058): leased claims, safe in every API process. */
  PUSH_SENDER: z.enum(['true', 'false']).default('true'),
  PUSH_POLL_MS: z.coerce.number().int().min(500).max(600_000).default(5_000),
  /** Origins allowed to call the API from a browser. Empty = none (BFF calls server-to-server). */
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((s) =>
      s
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
});

export type Env = z.infer<typeof EnvSchema> & {
  /**
   * WORKER_POOLS_ENABLED as decided from the RAW environment (ADR-0035): the schema's NODE_ENV
   * default ('development') must not turn pools on for a deployment that left NODE_ENV unset.
   */
  POOLS_ENABLED: boolean;
  /** The resolved spend-ledger task queue (ADR-0081); never the base queue. */
  SPEND_LEDGER_TASK_QUEUE: string;
  /** ALLOW_LOOPBACK_INTEGRATION_TARGETS decided from the raw environment (ADR-0036). */
  LOOPBACK_INTEGRATIONS: boolean;
  /** ALLOW_LOCAL_GIT_REPOSITORIES decided from the raw environment (ADR-0037). */
  LOCAL_GIT_ALLOWED: boolean;
  /** ALLOW_LOOPBACK_MODEL_ENDPOINTS decided from the raw environment (ADR-0034). */
  LOOPBACK_MODELS: boolean;
  /** SECRET_STORE_MASTER_KEY_REF resolved at startup; null = the secret store is off. */
  SECRET_STORE_KEYRING: MasterKeyring | null;
  /** VAPID keys parsed and checked at startup; null = browser push is off (ADR-0058). */
  VAPID: Vapid | null;
};

/**
 * Validates configuration at startup. Error messages name the offending keys and the
 * reason but never echo values, which may be secrets.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const r = EnvSchema.safeParse(source);
  if (r.success) {
    // Decided from the RAW NODE_ENV: unset (schema default 'development') counts as production.
    const rawDevOrTest = source.NODE_ENV === 'development' || source.NODE_ENV === 'test';
    if (!rawDevOrTest && r.data.DATABASE_URL.includes('aicos_owner')) {
      throw new Error(
        'Invalid configuration: DATABASE_URL must use the runtime role, not aicos_owner',
      );
    }
    // Service tokens (ADR-0038) must never be mistaken for, or accepted as, people's OIDC tokens.
    const norm = (u: string) => u.replace(/\/+$/, '');
    if (norm(r.data.SERVICE_TOKEN_ISSUER) === norm(r.data.OIDC_ISSUER))
      throw new Error(
        'Invalid configuration:\n  SERVICE_TOKEN_ISSUER: must differ from OIDC_ISSUER',
      );
    try {
      temporalTlsFromEnv(r.data);
      return {
        ...r.data,
        POOLS_ENABLED: workerPoolsEnabled(source),
        SPEND_LEDGER_TASK_QUEUE: spendLedgerTaskQueue(
          r.data.TEMPORAL_TASK_QUEUE,
          r.data.TEMPORAL_LEDGER_TASK_QUEUE,
          r.data.TEMPORAL_PLANNING_TASK_QUEUE,
        ),
        LOOPBACK_INTEGRATIONS: allowLoopbackIntegrationTargets(source),
        LOCAL_GIT_ALLOWED: allowLocalGitRepositories(source),
        LOOPBACK_MODELS: allowLoopbackModelEndpoints(source),
        SECRET_STORE_KEYRING: masterKeyringFromEnv(source),
        VAPID: loadVapid(r.data),
      };
    } catch (e) {
      throw new Error(`Invalid configuration:\n  ${(e as Error).message}`, { cause: e });
    }
  }
  const lines = r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
  throw new Error(`Invalid configuration:\n  ${lines.join('\n  ')}`);
}
