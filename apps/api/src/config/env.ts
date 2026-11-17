import { z } from 'zod';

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
   * Whether tenants may register plain-http loopback model endpoints (ADR-0034). Unset: allowed
   * outside production, refused in production.
   */
  ALLOW_LOOPBACK_MODEL_ENDPOINTS: z.enum(['true', 'false']).optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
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

export type Env = z.infer<typeof EnvSchema>;

/**
 * Validates configuration at startup. Error messages name the offending keys and the
 * reason but never echo values, which may be secrets.
 */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const r = EnvSchema.safeParse(source);
  if (r.success) {
    if (r.data.NODE_ENV === 'production' && r.data.DATABASE_URL.includes('aicos_owner')) {
      throw new Error(
        'Invalid configuration: DATABASE_URL must use the runtime role, not aicos_owner',
      );
    }
    return r.data;
  }
  const lines = r.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`);
  throw new Error(`Invalid configuration:\n  ${lines.join('\n  ')}`);
}
