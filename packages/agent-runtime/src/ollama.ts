import { modelHttp } from './model-http.js';
import { serializeModelRequest } from '@aicos/backend-native';
import { ModelError, type ModelAdapter, type ModelRequest, type ModelResponse } from './model.js';
import { modelResponse } from './model-response.js';
export { stripModelReasoning as stripReasoning } from '@aicos/backend-native';

/**
 * Local open-weight inference through Ollama's /api/chat (no data leaves the host).
 * Deterministic sampling (temperature 0, fixed seed) for reproducible runs. The step's output
 * allowance is sent as `num_predict`, so Ollama stops generating at it (ADR-0119).
 */
export class OllamaAdapter implements ModelAdapter {
  readonly id = 'ollama-chat@1';
  readonly provider = 'ollama';
  /** Local inference: explicitly free (RUN-003). */
  readonly pricing = { promptPer1kMicros: 0, completionPer1kMicros: 0 };
  /** `options.num_predict` is sent with every call that sets maxOutputTokens (ADR-0119). */
  readonly boundsOutput = true;

  constructor(
    readonly model: string,
    private readonly baseUrl: string,
    private readonly fetchImpl: typeof fetch | undefined = undefined,
  ) {}

  /** The exact JSON body of a call (`chat` sends these bytes; ADR-0069 input bound). */
  serializeRequest(req: ModelRequest): string {
    return serializeModelRequest(
      this.provider,
      JSON.stringify({
        model: this.model,
        messages: req.messages,
        tools: req.tools,
        maxOutputTokens: req.maxOutputTokens,
      }),
      false,
    );
  }

  async chat(req: ModelRequest): Promise<ModelResponse> {
    let res: Response;
    try {
      res = await (this.fetchImpl ?? modelHttp)(new URL('/api/chat', this.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: this.serializeRequest(req),
        signal: req.signal
          ? AbortSignal.any([AbortSignal.timeout(req.timeoutMs), req.signal])
          : AbortSignal.timeout(req.timeoutMs),
      });
    } catch (e) {
      throw new ModelError(`model endpoint unreachable: ${(e as Error).name}`, true);
    }
    if (!res.ok) {
      const transient = res.status >= 500 || res.status === 429;
      throw new ModelError(`model endpoint returned ${res.status}`, transient);
    }
    return modelResponse(res, this.provider, false, 0);
  }
}
