/**
 * Model endpoints and routing vocabulary (PRD RUN-007..009; ADR-0034).
 * Mirrored by CHECK constraints in migration 0015.
 */
export const ROUTING_MODES = ['ordered', 'observed'] as const;
export type RoutingMode = (typeof ROUTING_MODES)[number];

/** Sandbox network policy: the sandbox has no network, and no other value is accepted. */
export const SANDBOX_NETWORK = 'none' as const;

/** Model routes the conservative default execution policy allows (local inference only). */
export const DEFAULT_ALLOWED_MODEL_ROUTES: readonly string[] = ['ollama:qwen3:4b'];

/** Default run cost budget: one US dollar, in integer micro-dollars. */
export const DEFAULT_MAX_COST_MICROS = 1_000_000;

/** Integer micro-dollars as US dollars in plain words: 4096 → "$0.004096", 10_000_000 → "$10". */
export function usdFromMicros(micros: number): string {
  const sign = micros < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(micros));
  const whole = Math.floor(abs / 1_000_000);
  const frac = String(abs % 1_000_000)
    .padStart(6, '0')
    .replace(/0+$/, '');
  return `${sign}$${whole}${frac ? `.${frac}` : ''}`;
}

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];
// The exact rules of the model_endpoints.base_url CHECK (migration 0015), applied to the text as
// stored, so input the URL parser would normalize (e.g. an upper-case host) is refused with 400.
const HTTPS_RULE = /^https:\/\/[^/?#@\s]+(\/[^?#\s]*)?$/;
const LOOPBACK_RULE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?(\/[^?#\s]*)?$/;

/**
 * Base URL rule for model endpoints: https, or plain http to a loopback host only (a local
 * open-weight server). No credentials, query or fragment in the URL.
 */
export function isAllowedEndpointUrl(raw: string): boolean {
  if (raw.length > 500) return false;
  if (!HTTPS_RULE.test(raw) && !LOOPBACK_RULE.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === 'https:') return u.hostname.length > 0;
  return u.protocol === 'http:' && LOOPBACK.includes(u.hostname);
}

// https to a loopback host (any letter case, optional port) reaches this host just as well.
const HTTPS_LOOPBACK_RULE = /^https:\/\/(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?(\/|$)/i;

/**
 * True for an endpoint on this host, over http or https (gated by ALLOW_LOOPBACK_MODEL_ENDPOINTS).
 * Other https hosts that resolve to loopback (DNS) are not detected here; see ADR-0034.
 */
export function isLoopbackEndpointUrl(raw: string): boolean {
  if (LOOPBACK_RULE.test(raw) || HTTPS_LOOPBACK_RULE.test(raw)) return true;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && LOOPBACK.includes(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Deployment flag ALLOW_LOOPBACK_MODEL_ENDPOINTS: loopback endpoints reach services on the API or
 * worker host itself, so they default on only when the RAW NODE_ENV is exactly `development` or
 * `test`; unset NODE_ENV counts as production. An explicit "true"/"false" always wins.
 */
export function allowLoopbackModelEndpoints(env: Record<string, string | undefined>): boolean {
  const v = env.ALLOW_LOOPBACK_MODEL_ENDPOINTS;
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v !== undefined && v !== '')
    throw new Error('ALLOW_LOOPBACK_MODEL_ENDPOINTS must be "true" or "false"');
  return env.NODE_ENV === 'development' || env.NODE_ENV === 'test';
}
