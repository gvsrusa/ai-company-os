import { z } from 'zod';
import { MAX_OUTPUT_TOKENS_PER_CALL, ModelError, type ModelAdapter } from '@aicos/agent-runtime';
import { firstIssue, PoolEndpoint, type PoolModelOutcome } from './pool-contract.js';

/**
 * Planning calls on a private pool (ADR-0143): one tool-free model call of a plan draft whose
 * planner runs on the pool. The input carries the planning run's identity (tenant, planning run
 * and draft), the pinned route with its endpoint coordinates (the credential by reference, which
 * the pool resolves from its own environment), the planner's two messages and the enforced
 * output allowance. There is no tool list at all: the pool sends an empty one, so the planner can
 * change nothing. The answer is untrusted data that the platform re-validates (pool contract)
 * and parses as a plan before a person reviews it; no task exists until a person applies it.
 * Every older private worker release refuses this job kind; the lease claim never offers it to
 * one (feature `plan_call`).
 */
const Uuid = z.uuid();

export const PoolPlanInput = z
  .object({
    tenantId: Uuid,
    planningRunId: Uuid,
    draftId: Uuid,
    route: z.string().regex(/^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$/),
    endpoint: PoolEndpoint.nullable(),
    /** The planner's instructions and the objective as data: exactly these two messages. */
    messages: z.tuple([
      z.object({ role: z.literal('system'), content: z.string().max(100_000) }).strict(),
      z.object({ role: z.literal('user'), content: z.string().max(400_000) }).strict(),
    ]),
    /** ADR-0119: the planning run's output allowance, from its pinned token limit. */
    maxOutputTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS_PER_CALL),
    /** What is left of the planning run's time limit when the call was dispatched. */
    timeoutMs: z.number().int().min(1000).max(3_600_000),
  })
  .strict();
export type PoolPlanInput = z.infer<typeof PoolPlanInput>;

/** The pieces of the pool's own activities a planning call uses (pool.ts). */
export interface PoolPlanningTools {
  ownTenant(tenantId: string): void;
  adapterFor(route: string, tenantId: string, endpoint: PoolPlanInput['endpoint']): ModelAdapter;
  /** The pool's own cap on one call's output (the smaller one wins). */
  allowance(platform: number): number;
  invalid(message: string): Error;
}

export async function poolPlanCall(
  raw: unknown,
  signal: AbortSignal,
  tools: PoolPlanningTools,
): Promise<PoolModelOutcome> {
  const parsed = PoolPlanInput.safeParse(raw);
  if (!parsed.success) throw tools.invalid(`invalid pool job input: ${firstIssue(parsed.error)}`);
  const input = parsed.data;
  tools.ownTenant(input.tenantId);
  const started = Date.now();
  let adapter: ModelAdapter;
  try {
    adapter = tools.adapterFor(input.route, input.tenantId, input.endpoint);
  } catch (e) {
    return {
      ok: false,
      transient: false,
      error:
        `model route ${input.route} is unavailable on this private worker: ${(e as Error).message}`.slice(
          0,
          1000,
        ),
      latencyMs: 0,
    };
  }
  try {
    const res = await adapter.chat({
      messages: input.messages,
      // The planner has no tools (ADR-0059): none are offered, whatever the input said.
      tools: [],
      timeoutMs: input.timeoutMs,
      signal,
      maxOutputTokens: tools.allowance(input.maxOutputTokens),
    });
    return {
      ok: true,
      adapter: { id: adapter.id, provider: adapter.provider, model: adapter.model },
      response: {
        content: res.content,
        toolCalls: res.toolCalls,
        promptTokens: res.promptTokens,
        completionTokens: res.completionTokens,
        durationMs: Math.max(0, Math.round(res.durationMs)),
        ...(res.usageReported === undefined ? {} : { usageReported: res.usageReported }),
        ...(res.finishReason ? { finishReason: res.finishReason } : {}),
      },
      latencyMs: Date.now() - started,
    };
  } catch (e) {
    if (signal.aborted) throw e;
    return {
      ok: false,
      transient: e instanceof ModelError && e.transient,
      error: (e instanceof ModelError ? e.message : 'model call failed').slice(0, 1000),
      latencyMs: Date.now() - started,
    };
  }
}
