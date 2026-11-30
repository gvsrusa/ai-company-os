/**
 * Capability policy (PRD RUN-006, RUN-010, SEC-011, SAD §5.2): the tools a run may use are the
 * intersection of what the agent is granted, what the company policy allows, and what the
 * runtime actually implements. Instructions, task text and tool output cannot widen this set.
 */
export function effectiveTools(
  agentTools: readonly string[],
  policyTools: readonly string[],
  implemented: readonly string[],
): string[] {
  const policy = new Set(policyTools);
  const impl = new Set(implemented);
  return [...new Set(agentTools)].filter((t) => policy.has(t) && impl.has(t)).sort();
}

export type ToolDecision = { allowed: true } | { allowed: false; reason: string };

/** Risk metadata the gateway needs (see CatalogTool in tools.ts). */
export interface ToolRiskInfo {
  risk: 'read' | 'sandboxed' | 'high';
  approvalAction?: string;
}

/**
 * Decided server-side for every call, immediately before execution. A `high` tool is refused
 * unless it is wired to an approval action (NFR-002): it may only ask, never act.
 */
export function authorizeToolCall(
  name: string,
  effective: readonly string[],
  catalog: Readonly<Record<string, ToolRiskInfo>>,
): ToolDecision {
  if (!effective.includes(name))
    return { allowed: false, reason: `tool "${name.slice(0, 64)}" is not granted to this run` };
  const spec = Object.hasOwn(catalog, name) ? catalog[name] : undefined;
  // Fail closed: a tool without catalog metadata has no known risk class.
  if (!spec)
    return { allowed: false, reason: `tool "${name.slice(0, 64)}" is not in the tool catalog` };
  if (spec.risk === 'high' && !spec.approvalAction)
    return {
      allowed: false,
      reason: `tool "${name.slice(0, 64)}" is high-risk and has no approval path`,
    };
  return { allowed: true };
}

export interface RunLimits {
  maxSteps: number;
  maxToolCalls: number;
  maxTotalTokens: number;
  maxDurationSeconds: number;
  /** Integer micro-dollars; absent on runs queued before cost budgets existed. */
  maxCostMicros?: number;
}

export interface RunUsage {
  steps: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  /** Integer micro-dollars. */
  costMicros: number;
}

/**
 * Returns the exhausted budget, or null (RUN-003). The workflow checks it before each model step
 * (never during one); tool calls are bounded separately by toolCallBudgetExhausted.
 */
export function exhaustedBudget(
  usage: RunUsage,
  limits: RunLimits,
  elapsedMs: number,
): string | null {
  if (elapsedMs >= limits.maxDurationSeconds * 1000)
    return `duration limit of ${limits.maxDurationSeconds}s reached`;
  if (usage.promptTokens + usage.completionTokens >= limits.maxTotalTokens)
    return `token limit of ${limits.maxTotalTokens} reached`;
  // Like tokens, checked before each step: the step that crosses the limit completes. Free
  // (local) inference never exhausts it. A zero budget therefore allows at most one paid step:
  // the check sees cost 0 before the first priced call, which completes and is charged, and the
  // run stops before the next step. Runs queued before cost budgets existed carry no limit.
  // The worker also refuses, before sending, any paid call whose reservation would not fit what
  // is left of this budget (settled, held and ambiguous calls of the run counted), on every
  // project (ADR-0069, ADR-0088); this check remains for runs whose usage is only known after.
  const cost = usage.costMicros;
  if (cost > 0 && cost >= (limits.maxCostMicros ?? Number.POSITIVE_INFINITY))
    return `cost limit of ${limits.maxCostMicros} micro-dollars reached`;
  if (usage.steps >= limits.maxSteps) return `step limit of ${limits.maxSteps} reached`;
  return null;
}

/**
 * ADR-0102: checked right after a model answer, before any of its tool calls or a publication.
 * Strictly over the limit only: an answer that brings the run exactly to `maxTotalTokens` may
 * still be acted on (a final answer finishes; the next model step is refused by
 * exhaustedBudget, which stops at `>=`). Deterministic (workflow code).
 */
export function tokensOverLimit(
  usage: Pick<RunUsage, 'promptTokens' | 'completionTokens'>,
  limits: Pick<RunLimits, 'maxTotalTokens'>,
): { limit: number; used: number; reason: string } | null {
  const used = usage.promptTokens + usage.completionTokens;
  const limit = limits.maxTotalTokens;
  if (used <= limit) return null;
  return {
    limit,
    used,
    reason: `token_limit_exceeded: the model's answer brought the run to ${used} tokens, over its limit of ${limit}; none of its tool calls ran and nothing was published`,
  };
}

export function toolCallBudgetExhausted(usage: RunUsage, limits: RunLimits): string | null {
  return usage.toolCalls >= limits.maxToolCalls
    ? `tool-call limit of ${limits.maxToolCalls} reached`
    : null;
}

/** ADR-0189: a tool batch larger than the run's remaining tool-call allowance. */
export interface OversizedToolBatch {
  /** Calls in the model's answer. */
  requested: number;
  /** Tool calls the run had left before the answer (at least 1). */
  remaining: number;
  /** The run's tool-call limit. */
  limit: number;
  reason: string;
}

/**
 * ADR-0189: checked once per answer, after it is validated and its usage recorded, before its
 * first tool call: a batch that does not fit what is left of the tool-call allowance runs none
 * of its calls. Null when the batch fits exactly or with room, and when nothing is left at all
 * (that case keeps toolCallBudgetExhausted's own reason; it ran none of the calls either).
 * Deterministic (workflow code).
 */
export function oversizedToolBatch(
  requested: number,
  usage: Pick<RunUsage, 'toolCalls'>,
  limits: Pick<RunLimits, 'maxToolCalls'>,
): OversizedToolBatch | null {
  const remaining = limits.maxToolCalls - usage.toolCalls;
  if (remaining <= 0 || requested <= remaining) return null;
  return {
    requested,
    remaining,
    limit: limits.maxToolCalls,
    reason: `tool_batch_over_allowance: Requested ${requested} tool calls with ${remaining} remaining. None of them ran; the run's tool-call limit is ${limits.maxToolCalls}`,
  };
}

/**
 * Model step sequence numbers (NFR-010): every attempt of the step activity (Temporal retries it
 * up to MODEL_STEP_ATTEMPTS times) gets its own two slots for a fallback/failure record, so an
 * event written by one attempt can never swallow a different event of a later attempt (run events
 * are idempotent per sequence number). The workflow reserves MODEL_STEP_SEQS per step.
 */
export const MODEL_STEP_ATTEMPTS = 3;
export const MODEL_STEP_SEQS = 2 + 2 * MODEL_STEP_ATTEMPTS;

export function modelStepSeqs(
  seq: number,
  attempt: number,
): { requested: number; first: number; second: number; completed: number } {
  const k = Math.min(Math.max(attempt, 1), MODEL_STEP_ATTEMPTS) - 1;
  return {
    requested: seq,
    first: seq + 1 + 2 * k,
    second: seq + 2 + 2 * k,
    completed: seq + MODEL_STEP_SEQS - 1,
  };
}

/** Why a model answer cannot be acted on (ADR-0097). */
export type IncompleteAnswer = {
  kind: 'truncated' | 'empty' | 'filtered';
  /** The provider's completion reason, when it gave one. */
  finishReason: string | null;
  reason: string;
};

/**
 * A model answer the run must not act on (ADR-0097): one the provider says it cut off at the
 * output limit (`length`, whether it carries text or a partial tool call), or one with neither
 * text nor a tool call (for example only reasoning, which adapters strip). Such an answer ends
 * the run failed before any of its tool calls runs or anything is published. A tool-only answer
 * and a final explanation that changed nothing are complete. Deterministic (workflow code).
 */
export function incompleteAnswer(res: {
  content: string;
  toolCalls: readonly unknown[];
  finishReason?: string;
}): IncompleteAnswer | null {
  const finishReason = res.finishReason ?? null;
  if (finishReason === 'length')
    return {
      kind: 'truncated',
      finishReason,
      reason:
        res.toolCalls.length > 0
          ? 'incomplete_model_answer: the model stopped at its output limit (finish reason "length") in the middle of a tool call; none of its tool calls ran and nothing was published'
          : 'incomplete_model_answer: the model stopped at its output limit (finish reason "length") before finishing its answer; nothing was published',
    };
  if (res.toolCalls.length === 0 && res.content.trim() === '')
    return {
      kind: 'empty',
      finishReason,
      reason: `incomplete_model_answer: the model returned neither an answer nor a tool call${finishReason ? ` (finish reason "${finishReason}")` : ''}; nothing was published`,
    };
  return null;
}

/**
 * ADR-0113: a model answer the provider explicitly marked as stopped by its content filter
 * (`finish_reason: "content_filter"`). Whatever text or tool calls survived the filter are not
 * acted on: the run ends failed before any of its tool calls runs or anything is published, and
 * a planner answer is never offered as a plan. Only the explicit reason counts; a provider that
 * omits it, or reports `stop` / `tool_calls`, is unaffected. Deterministic (workflow code); the
 * task workflow gates it behind its own patch marker.
 */
export function filteredAnswer(res: {
  content: string;
  toolCalls: readonly unknown[];
  finishReason?: string;
}): IncompleteAnswer | null {
  if (res.finishReason !== 'content_filter') return null;
  return {
    kind: 'filtered',
    finishReason: 'content_filter',
    reason:
      res.toolCalls.length > 0
        ? 'content_filtered: the model provider stopped the answer with its content filter (finish reason "content_filter"); none of its tool calls ran and nothing was published'
        : 'content_filtered: the model provider stopped the answer with its content filter (finish reason "content_filter"); nothing was published',
  };
}

// ADR-0137: the repeated deterministic tool refusal cutoff (workflow-safe, like this module).
export * from './refusal-streak.js';
export * from './read-streak.js';
// ADR-0184: unique tool-call IDs within one model response (workflow-safe, like this module).
export * from './tool-call-ids.js';
