import { OllamaAdapter, parseModelRoute, type ModelAdapter } from '@aicos/agent-runtime';

/**
 * Model routes this worker can serve. Only local Ollama inference is wired in M3; a route for
 * any other provider fails the run explicitly instead of silently falling back (SAD §10.4).
 */
export function modelRegistry(ollamaUrl: string): (route: string) => ModelAdapter {
  const cache = new Map<string, ModelAdapter>();
  return (route) => {
    const hit = cache.get(route);
    if (hit) return hit;
    const { provider, model } = parseModelRoute(route);
    if (provider !== 'ollama')
      throw new Error(`model provider "${provider}" is not available on this worker`);
    const adapter = new OllamaAdapter(model, ollamaUrl);
    cache.set(route, adapter);
    return adapter;
  };
}
