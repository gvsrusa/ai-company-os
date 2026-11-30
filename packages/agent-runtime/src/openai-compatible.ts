import {
  completionReason,
  ModelError,
  type ChatMessage,
  type ModelAdapter,
  type ModelPricing,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from './model.js';
import { stripReasoning } from './ollama.js';
import { assignToolCallIds } from './tool-call-ids.js';

interface ChatCompletionResponse {
  id?: unknown;
  choices?: {
    finish_reason?: unknown;
    message?: {
      content?: string | null;
      tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[];
    };
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

const toOpenAI = (m: ChatMessage) => {
  switch (m.role) {
    case 'tool':
      return { role: 'tool', tool_call_id: m.toolCallId, content: m.content };
    case 'assistant':
      return {
        role: 'assistant',
        content: m.content,
        ...(m.toolCalls?.length
          ? {
              tool_calls: m.toolCalls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.arguments) },
              })),
            }
          : {}),
      };
    default:
      return { role: m.role, content: m.content };
  }
};

/**
 * Function arguments arrive as a JSON string. Anything that is not a JSON object is reported, not
 * coerced: the gateway refuses the call with the reason so it never runs on made-up arguments.
 */
function parseArguments(raw: unknown): { args: Record<string, unknown>; invalid?: string } {
  let v = raw;
  if (raw === undefined || raw === null || raw === '') return { args: {} };
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return { args: {}, invalid: 'the tool-call arguments are not valid JSON' };
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v)
    ? { args: v as Record<string, unknown> }
    : { args: {}, invalid: 'the tool-call arguments are not a JSON object' };
}

/**
 * The request provably never left this host: the connection was never established (refused,
 * unresolvable or unreachable host). A timeout or a reset after connecting proves nothing.
 */
const NOT_SENT = new Set([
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

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0;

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
    private readonly fetchImpl: typeof fetch = fetch,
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
    return JSON.stringify({
      model: this.model,
      stream: false,
      temperature: 0,
      seed: 7,
      ...(this.storeCompletions ? { store: true } : {}),
      ...(req.maxOutputTokens !== undefined ? { max_tokens: req.maxOutputTokens } : {}),
      messages: req.messages.map(toOpenAI),
      ...(req.tools.length
        ? { tools: req.tools.map((t) => ({ type: 'function', function: t })) }
        : {}),
    });
  }

  async chat(req: ModelRequest): Promise<ModelResponse> {
    const url = new URL(
      'chat/completions',
      this.baseUrl.endsWith('/') ? this.baseUrl : `${this.baseUrl}/`,
    );
    const started = Date.now();
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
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
      );
    }
    let body: ChatCompletionResponse;
    try {
      body = (await res.json()) as ChatCompletionResponse;
    } catch {
      throw new ModelError('model endpoint returned a malformed response', false);
    }
    const responseId = providerResponseId(body?.id);
    const choice = body?.choices?.[0];
    const message = choice?.message;
    const finishReason = completionReason(choice?.finish_reason);
    if (!message)
      throw new ModelError('model endpoint returned no choice', false, 'unknown', responseId);
    const raw = message.tool_calls ?? [];
    // ADR-0184: a generated ID never collides with an explicit one (duplicates stay visible).
    const ids = assignToolCallIds(raw.map((c) => (typeof c.id === 'string' ? c.id : null)));
    const calls: ToolCall[] = raw.map((c, i) => {
      const parsed = parseArguments(c.function?.arguments);
      return {
        id: ids[i] ?? `call_${i}`,
        name: typeof c.function?.name === 'string' ? c.function.name : '',
        arguments: parsed.args,
        ...(parsed.invalid ? { invalid: parsed.invalid } : {}),
      };
    });
    const prompt = body.usage?.prompt_tokens;
    const completion = body.usage?.completion_tokens;
    const reported = isCount(prompt) && isCount(completion);
    const priced = this.pricing.promptPer1kMicros > 0 || this.pricing.completionPer1kMicros > 0;
    // A priced route that does not report usage cannot be metered: refuse rather than charge 0.
    if (!reported && priced)
      throw new ModelError(
        'model endpoint reported no token usage, so a priced route cannot be metered',
        false,
        'unknown',
        responseId,
      );
    return {
      content: stripReasoning(message.content ?? ''),
      toolCalls: calls,
      promptTokens: reported ? prompt : 0,
      completionTokens: reported ? completion : 0,
      durationMs: Date.now() - started,
      usageReported: reported,
      ...(responseId ? { providerResponseId: responseId } : {}),
      ...(finishReason ? { finishReason } : {}),
    };
  }
}
