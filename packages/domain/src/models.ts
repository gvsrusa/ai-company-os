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

const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]'];

/**
 * Base URL rule for model endpoints: https, or plain http to a loopback host only (a local
 * open-weight server). No credentials, query or fragment in the URL.
 */
export function isAllowedEndpointUrl(raw: string): boolean {
  if (raw.length > 500 || /\s/.test(raw)) return false;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash || raw.includes('?') || raw.includes('#'))
    return false;
  if (u.protocol === 'https:') return u.hostname.length > 0;
  return u.protocol === 'http:' && LOOPBACK.includes(u.hostname);
}
