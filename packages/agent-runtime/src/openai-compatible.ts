import { modelHttp } from './model-http.js';
import { serializeModelRequest } from '@aicos/backend-native';
import {
  ModelError,
  type ModelAdapter,
  type ModelPricing,
  type ModelRequest,
  type ModelResponse,
} from './model.js';
import { modelResponse } from './model-response.js';

/**
 * The request provably never left this host: the connection was never established (refused,
 * unresolvable or unreachable host). A timeout or a reset after connecting proves nothing.
 */
const NOT_SENT = new Set([
  'MODEL_NOT_SENT',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);
function notSent(e: unknown): boolean {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' && NOT_SENT.has(cause.code);
}

/** A provider response id the ledger can record (ADR-0083); anything else is not captured. */
export const PROVIDER_RESPONSE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
export const providerResponseId = (v: unknown): string | undefined =>
  typeof v === 'string' && PROVIDER_RESPONSE_ID.test(v) ? v : undefined;

/**
 * Chat completions against any OpenAI-compatible endpoint (RUN-007): open-weight servers (Ollama,
 * vLLM, llama.cpp) and commercial providers that speak the same protocol. The endpoint, its
 * credential and its prices come from a company's model_endpoints row; the API key, when there is
 * one, is sent only as a bearer token and never appears in errors. Deterministic sampling.
 */
export class OpenAICompatibleAdapter implements ModelAdapter {
  readonly id = 'openai-compatible-chat@1';
  readonly provider = 'openai-compatible';
  /** `max_tokens` is sent with every call that sets maxOutputTokens (ADR-0069). */
  readonly boundsOutput = true;

  constructor(
    readonly model: string,
    private readonly baseUrl: string,
    readonly pricing: ModelPricing,
    private readonly apiKey?: string,
    private readonly fetchImpl: typeof fetch | undefined = undefined,
    /**
     * The endpoint's opt-in to stored completion receipts (ADR-0088): `store: true` asks the
     * provider to retain the prompt and the completion, so its usage record can be read back
     * by response id. Off unless an owner or admin turned it on for the endpoint.
     */
    readonly storeCompletions = false,
  ) {}

  /**
   * The exact JSON body of a call (the input bound and the reservation digest are computed from
   * it, ADR-0069; `chat` sends these bytes).
   */
  serializeRequest(req: ModelRequest): string {
    return serializeModelRequest(
      this.provider,
      JSON.stringify({
        model: this.model,
        messages: req.messages,
        tools: req.tools,
        maxOutputTokens: req.maxOutputTokens,
      }),
      this.storeCompletions,
    );
  }

  async chat(req: ModelRequest): Promise<ModelResponse> {
    const url = new URL(
      'chat/completions',
      this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`,
    );
    const started = Date.now();
    let res: Response;
    try {
      res = await (this.fetchImpl ?? modelHttp)(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: this.serializeRequest(req),
        // Never follow a redirect: the configured URL is the only host the key and prompt may
        // reach (SSRF). A 3xx is a permanent misconfiguration, not an outage.
        redirect: 'manual',
        signal: req.signal
          ? AbortSignal.any([AbortSignal.timeout(req.timeoutMs), req.signal])
          : AbortSignal.timeout(req.timeoutMs),
      });
    } catch (e) {
      throw new ModelError(
        `model endpoint unreachable: ${(e as Error).name}`,
        true,
        notSent(e) ? 'not_sent' : 'unknown',
      );
    }
    if (res.status >= 300 && res.status < 400)
      throw new ModelError(
        `model endpoint redirected (${res.status}); redirects are not followed`,
        false,
        'refused',
      );
    if (!res.ok) {
      const transient = res.status >= 500 || res.status === 429;
      // A 4xx (429 included) is a refusal before any work; a 5xx may have done (billed) work.
      throw new ModelError(
        this.storeCompletions && res.status >= 400 && res.status < 500 && res.status !== 429
          ? `model endpoint returned ${res.status}; this endpoint sends store: true (stored completion receipts), which a provider that does not support it refuses — turn the setting off if it does not`
          : `model endpoint returned ${res.status}`,
        transient,
        res.status < 500 ? 'refused' : 'unknown',
        undefined,
        res.status,
        res.headers.get('retry-after')?.slice(0, 64) ?? undefined,
      );
    }
    const priced = this.pricing.promptPer1kMicros > 0 || this.pricing.completionPer1kMicros > 0;
    return modelResponse(res, this.provider, priced, started);
  }
}
