import {
  OllamaAdapter,
  OpenAICompatibleAdapter,
  parseModelRoute,
  parseOpenAICompatibleRoute,
  type ModelAdapter,
  type ModelPricing,
} from '@aicos/agent-runtime';
import { allowLoopbackModelEndpoints, isLoopbackEndpointUrl } from '@aicos/domain';
import { resolveTenantEnvSecret } from '@aicos/integrations';

/** A company's OpenAI-compatible endpoint, as the run-bound worker reads it (RUN-007). */
export interface ModelEndpointConfig {
  alias: string;
  baseUrl: string;
  /** Tenant-namespaced secret reference (ADR-0028), or null for a keyless local server. */
  credentialRef: string | null;
  pricing: ModelPricing;
  /** Send `store: true` on every call (stored completion receipts, ADR-0088). Default off. */
  storeCompletions?: boolean;
}

export interface RouteContext {
  tenantId: string;
  /** The endpoint an `openai-compatible:<alias>:<model>` route names; null for other routes. */
  endpoint: ModelEndpointConfig | null;
  /**
   * The endpoint's credential, already resolved by the caller (the platform worker resolves
   * env: and vault: references in the run's scope). Absent: the registry resolves an env:
   * reference from this process's environment (private pools; vault: is refused there).
   */
  credential?: string | null;
}

export type ModelRegistry = ((route: string, ctx: RouteContext) => ModelAdapter) & {
  transport?: { ollamaUrl: string; allowLoopbackEndpoints: boolean };
};

/**
 * Model routes this worker can serve: local Ollama (native API) and OpenAI-compatible endpoints
 * configured per company. Any other provider fails explicitly instead of silently falling back
 * (SAD §10.4); proprietary non-OpenAI-compatible APIs have no adapter (ADR-0034).
 * Loopback endpoints are refused unless ALLOW_LOOPBACK_MODEL_ENDPOINTS allows them (default: on
 * only when NODE_ENV is exactly development or test; unset counts as production).
 */
export function modelRegistry(
  ollamaUrl: string,
  opts: { allowLoopbackEndpoints: boolean } = {
    allowLoopbackEndpoints: allowLoopbackModelEndpoints(process.env),
  },
): ModelRegistry {
  const cache = new Map<string, ModelAdapter>();
  const registry: ModelRegistry = (route, ctx) => {
    const compatible = parseOpenAICompatibleRoute(route);
    if (compatible) {
      if (!ctx.endpoint || ctx.endpoint.alias !== compatible.alias)
        throw new Error(`no model endpoint "${compatible.alias}" is configured for this company`);
      // ALLOW_LOOPBACK_MODEL_ENDPOINTS (ADR-0034): a tenant endpoint must not reach this host.
      if (!opts.allowLoopbackEndpoints && isLoopbackEndpointUrl(ctx.endpoint.baseUrl))
        throw new Error('loopback model endpoints are disabled on this deployment');
      // Resolved per use, never cached: the key belongs to the tenant (ADR-0028).
      const key =
        ctx.credential !== undefined
          ? (ctx.credential ?? undefined)
          : ctx.endpoint.credentialRef
            ? resolveTenantEnvSecret(ctx.endpoint.credentialRef, ctx.tenantId)
            : undefined;
      return new OpenAICompatibleAdapter(
        compatible.model,
        ctx.endpoint.baseUrl,
        ctx.endpoint.pricing,
        key,
        undefined,
        ctx.endpoint.storeCompletions === true,
      );
    }
    const hit = cache.get(route);
    if (hit) return hit;
    const { provider, model } = parseModelRoute(route);
    if (provider !== 'ollama')
      throw new Error(`model provider "${provider}" is not available on this worker`);
    const adapter = new OllamaAdapter(model, ollamaUrl);
    cache.set(route, adapter);
    return adapter;
  };
  registry.transport = { ollamaUrl, allowLoopbackEndpoints: opts.allowLoopbackEndpoints };
  return registry;
}
