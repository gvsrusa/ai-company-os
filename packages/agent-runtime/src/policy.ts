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

/** Returns the exhausted budget, or null. Checked before every model step and tool call (RUN-003). */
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
  // (local) inference never exhausts it, so a zero budget means "free models only". Runs queued
  // before cost budgets existed carry no limit.
  const cost = usage.costMicros;
  if (cost > 0 && cost >= (limits.maxCostMicros ?? Number.POSITIVE_INFINITY))
    return `cost limit of ${limits.maxCostMicros} micro-dollars reached`;
  if (usage.steps >= limits.maxSteps) return `step limit of ${limits.maxSteps} reached`;
  return null;
}

export function toolCallBudgetExhausted(usage: RunUsage, limits: RunLimits): string | null {
  return usage.toolCalls >= limits.maxToolCalls
    ? `tool-call limit of ${limits.maxToolCalls} reached`
    : null;
}
