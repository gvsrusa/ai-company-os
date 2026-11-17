/** Provider-neutral model contract (SAD §10.3 ModelAdapter). */
export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; name: string; content: string };

export interface ModelRequest {
  messages: ChatMessage[];
  tools: ToolSpec[];
  /** Deadline for this single call. */
  timeoutMs: number;
  /** Aborts the call early (e.g. the run was cancelled). */
  signal?: AbortSignal;
}

export interface ModelResponse {
  content: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
}

export interface ModelAdapter {
  /** Adapter identity + version, persisted on every run (RUN-011). */
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  chat(req: ModelRequest): Promise<ModelResponse>;
}

/** Transient failures may be retried with backoff; permanent ones must not be (SAD §10.6). */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
  ) {
    super(message);
  }
}

/** `provider:model`, e.g. `ollama:qwen3:4b`. */
export function parseModelRoute(route: string): { provider: string; model: string } {
  const i = route.indexOf(':');
  if (i <= 0 || i === route.length - 1) throw new Error(`invalid model route "${route}"`);
  return { provider: route.slice(0, i), model: route.slice(i + 1) };
}
