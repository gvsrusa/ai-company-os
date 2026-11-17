import { z } from 'zod';

const Schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  APP_BASE_URL: z.url(),
  API_BASE_URL: z.url(),
  OIDC_ISSUER: z.url(),
  OIDC_CLIENT_ID: z.string().min(1),
  OIDC_CLIENT_SECRET: z.string().min(16),
  /** Seals session cookies (A256GCM). At least 32 characters of high-entropy secret. */
  SESSION_SECRET: z.string().min(32),
  /** DEV/TEST-ONLY: permit a plain-HTTP issuer in a production build (local acceptance runs). */
  OIDC_ALLOW_INSECURE_ISSUER: z.enum(['true', 'false']).default('false'),
});
export type WebEnv = z.infer<typeof Schema>;

let cached: WebEnv | undefined;

/** Validated on first use; error names keys only, never values. */
export function webEnv(): WebEnv {
  if (cached) return cached;
  const r = Schema.safeParse(process.env);
  if (!r.success) {
    throw new Error(
      `Invalid web configuration: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  cached = r.data;
  return cached;
}
