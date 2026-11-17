import {
  ModelError,
  type ChatMessage,
  type ModelAdapter,
  type ModelPricing,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from './model.js';
import { stripReasoning } from './ollama.js';

interface ChatCompletionResponse {
  choices?: {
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

/** Function arguments arrive as a JSON string; anything that is not an object becomes `{}`. */
function parseArguments(raw: unknown): Record<string, unknown> {
  let v = raw;
  if (typeof raw === 'string') {
    try {
      v = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

/**
 * Chat completions against any OpenAI-compatible endpoint (RUN-007): open-weight servers (Ollama,
 * vLLM, llama.cpp) and commercial providers that speak the same protocol. The endpoint, its
 * credential and its prices come from a company's model_endpoints row; the API key, when there is
 * one, is sent only as a bearer token and never appears in errors. Deterministic sampling.
 */
export class OpenAICompatibleAdapter implements ModelAdapter {
  readonly id = 'openai-compatible-chat@1';
  readonly provider = 'openai-compatible';

  constructor(
    readonly model: string,
    private readonly baseUrl: string,
    readonly pricing: ModelPricing,
    private readonly apiKey?: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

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
        body: JSON.stringify({
          model: this.model,
          stream: false,
          temperature: 0,
          seed: 7,
          messages: req.messages.map(toOpenAI),
          ...(req.tools.length
            ? { tools: req.tools.map((t) => ({ type: 'function', function: t })) }
            : {}),
        }),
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
    let body: ChatCompletionResponse;
    try {
      body = (await res.json()) as ChatCompletionResponse;
    } catch {
      throw new ModelError('model endpoint returned a malformed response', false);
    }
    const message = body.choices?.[0]?.message;
    if (!message) throw new ModelError('model endpoint returned no choice', false);
    const calls: ToolCall[] = (message.tool_calls ?? []).map((c, i) => ({
      id: typeof c.id === 'string' && c.id ? c.id : `call_${i}`,
      name: typeof c.function?.name === 'string' ? c.function.name : '',
      arguments: parseArguments(c.function?.arguments),
    }));
    return {
      content: stripReasoning(message.content ?? ''),
      toolCalls: calls,
      promptTokens: body.usage?.prompt_tokens ?? 0,
      completionTokens: body.usage?.completion_tokens ?? 0,
      durationMs: Date.now() - started,
    };
  }
}
