import { modelHttp } from './model-http.js';
import { serializeModelRequest } from '@aicos/backend-native';
import {
  completionReason,
  ModelError,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
  type ToolCall,
} from './model.js';
import { assignToolCallIds } from './tool-call-ids.js';

interface OllamaChatResponse {
  message?: {
    content?: string;
    tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown } }[];
  };
  prompt_eval_count?: number;
  eval_count?: number;
  total_duration?: number;
  /** `stop`, `length` (num_predict reached) or `load`. */
  done_reason?: unknown;
}

/** Removes reasoning blocks some open-weight models emit even when thinking is disabled. */
export function stripReasoning(text: string): string {
  return text
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/^[\s\S]*<\/think>/, '')
    .trim();
}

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
    const body = (await res.json()) as OllamaChatResponse;
    const raw = body.message?.tool_calls ?? [];
    // ADR-0184: a generated ID never collides with an explicit one (duplicates stay visible).
    const ids = assignToolCallIds(raw.map((c) => (typeof c.id === 'string' ? c.id : null)));
    const calls: ToolCall[] = raw.map((c, i) => ({
      id: ids[i] ?? `call_${i}`,
      name: typeof c.function?.name === 'string' ? c.function.name : '',
      arguments:
        c.function?.arguments && typeof c.function.arguments === 'object'
          ? (c.function.arguments as Record<string, unknown>)
          : {},
    }));
    const finish = completionReason(body.done_reason);
    return {
      content: stripReasoning(body.message?.content ?? ''),
      toolCalls: calls,
      promptTokens: body.prompt_eval_count ?? 0,
      completionTokens: body.eval_count ?? 0,
      durationMs: Math.round((body.total_duration ?? 0) / 1e6),
      ...(finish ? { finishReason: finish } : {}),
    };
  }
}
