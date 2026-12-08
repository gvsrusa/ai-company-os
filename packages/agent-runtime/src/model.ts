import { modelCallCost } from '@aicos/backend-native';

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
  /**
   * Set when the provider returned arguments that are not a JSON object. The gateway refuses
   * such a call with this reason (TOOL_REJECTED); it never runs with substituted arguments.
   */
  invalid?: string;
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
  /**
   * Ceiling on all billable output of this call (reasoning included), sent to the provider so it
   * enforces it (ADR-0069). Adapters that cannot enforce one leave `boundsOutput` unset.
   */
  maxOutputTokens?: number;
}

export interface ModelResponse {
  content: string;
  toolCalls: ToolCall[];
  promptTokens: number;
  completionTokens: number;
  durationMs: number;
  /** False when the provider reported no token usage (allowed only on a free route). */
  usageReported?: boolean;
  /**
   * The provider's identifier of this answer (an OpenAI-compatible `chat.completion` id), when
   * it sent a well-formed one. Recorded with the call's reservation (ADR-0083).
   */
  providerResponseId?: string;
  /**
   * Why the provider stopped generating, as it said (`stop`, `length`, `tool_calls`, ...),
   * normalised by `completionReason`; absent when it did not say (ADR-0097). `length` means the
   * answer was cut off at its output limit and must not be acted on.
   */
  finishReason?: string;
}

/**
 * A provider's completion reason in a recordable form: lower-case letters, digits and
 * underscores, at most 40 characters. Anything else (absent, empty, odd) is not recorded.
 */
export function completionReason(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const r = v.trim().toLowerCase();
  return /^[a-z][a-z0-9_]{0,39}$/.test(r) ? r : undefined;
}

/** Integer micro-dollars per 1000 tokens (RUN-003, OPS-002). */
export interface ModelPricing {
  promptPer1kMicros: number;
  completionPer1kMicros: number;
}

export interface ModelAdapter {
  /** Adapter identity + version, persisted on every run (RUN-011). */
  readonly id: string;
  readonly provider: string;
  readonly model: string;
  /** Explicit, never implied: local inference declares zero. */
  readonly pricing: ModelPricing;
  chat(req: ModelRequest): Promise<ModelResponse>;
  /** True when `chat` sends `maxOutputTokens` as a provider-enforced output ceiling. */
  readonly boundsOutput?: boolean;
  /**
   * The exact request body `chat` sends for `req` (history, tool schemas and settings), used to
   * bound the call's input tokens before it is authorized (ADR-0069).
   */
  serializeRequest?(req: ModelRequest): string;
}

/** Cost of one call in integer micro-dollars, rounded up. */
export function callCostMicros(
  usage: { promptTokens: number; completionTokens: number },
  pricing: ModelPricing,
): number {
  return modelCallCost(
    usage.promptTokens,
    usage.completionTokens,
    pricing.promptPer1kMicros,
    pricing.completionPer1kMicros,
  );
}

/**
 * Transient failures may be retried with backoff; permanent ones must not be (SAD §10.6).
 * Transient means the provider is unavailable (connection refused or reset, timeout, HTTP 5xx or
 * 429): the only failures that may fall back to the next allowed route (RUN-008).
 */
export class ModelError extends Error {
  constructor(
    message: string,
    readonly transient: boolean,
    /**
     * What is known about billing (ADR-0069): `not_sent` — the request never left this host
     * (no connection was established); `refused` — the provider answered with a refusal before
     * doing the work (HTTP 3xx/4xx); `unknown` — it may have been processed and billed (timeout,
     * dropped connection, 5xx, malformed or unmetered answer).
     */
    readonly delivery: 'not_sent' | 'refused' | 'unknown' = 'unknown',
    /**
     * The provider's identifier of the answer that arrived but could not be used (no usage, no
     * choice), so its usage record can be matched to this attempt later (ADR-0083).
     */
    readonly providerResponseId?: string,
    /** The provider's HTTP status when it answered with one (key-group rotation, ADR-0225). */
    readonly status?: number,
    /** The provider's `Retry-After` on a 429, as sent. */
    readonly retryAfter?: string,
  ) {
    super(message);
  }
}

/** Version of this package, recorded on every run as `adapter_version` (RUN-011). */
export const AGENT_RUNTIME_VERSION = '@aicos/agent-runtime@0.1.0';

/** `openai-compatible:<connectionAlias>:<model>` (RUN-007). */
export function parseOpenAICompatibleRoute(route: string): { alias: string; model: string } | null {
  const m = /^openai-compatible:([a-z0-9][a-z0-9-]{1,39}):(.+)$/.exec(route);
  return m?.[1] && m[2] ? { alias: m[1], model: m[2] } : null;
}

/** `provider:model`, e.g. `ollama:qwen3:4b`. */
export function parseModelRoute(route: string): { provider: string; model: string } {
  const i = route.indexOf(':');
  if (i <= 0 || i === route.length - 1) throw new Error(`invalid model route "${route}"`);
  return { provider: route.slice(0, i), model: route.slice(i + 1) };
}
