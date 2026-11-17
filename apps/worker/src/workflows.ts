import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  proxyActivities,
} from '@temporalio/workflow';
import {
  exhaustedBudget,
  MODEL_STEP_ATTEMPTS,
  MODEL_STEP_SEQS,
  toolCallBudgetExhausted,
  type RunUsage,
} from '@aicos/agent-runtime/policy';
import type { Activities, Outcome } from './activities.js';
import type { ChatMessage } from '@aicos/agent-runtime';

// Deterministic workflow code only (SAD §10.1): every side effect lives in an activity.
const NON_RETRYABLE = [
  'EnvelopeRejected',
  'RunNotFound',
  'ModelRouteUnavailable',
  'RepositoryNotReady',
  'SecretUnavailable',
  'ProviderError',
];
const store = proxyActivities<Activities>({
  // Tool calls include sandboxed test runs (up to 120 s).
  startToCloseTimeout: '3 minutes',
  retry: {
    initialInterval: '1 second',
    backoffCoefficient: 2,
    maximumAttempts: 6,
    nonRetryableErrorTypes: NON_RETRYABLE,
  },
});
const code = proxyActivities<Activities>({
  startToCloseTimeout: '6 minutes',
  retry: {
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
    maximumAttempts: 4,
    nonRetryableErrorTypes: NON_RETRYABLE,
  },
});
const model = proxyActivities<Activities>({
  startToCloseTimeout: '3 minutes',
  heartbeatTimeout: '20 seconds',
  retry: {
    initialInterval: '2 seconds',
    backoffCoefficient: 2,
    // Each attempt has its own event slots (modelStepSeqs); keep these two in step.
    maximumAttempts: MODEL_STEP_ATTEMPTS,
    nonRetryableErrorTypes: [
      'PermanentModelError',
      'EnvelopeRejected',
      'RunNotFound',
      'ModelRouteUnavailable',
    ],
  },
});

const failureMessage = (e: unknown): string => {
  const cause = e instanceof ActivityFailure ? e.cause : e;
  if (cause instanceof ApplicationFailure) return `${cause.type ?? 'error'}: ${cause.message}`;
  return cause instanceof Error ? cause.message : 'unknown failure';
};

/**
 * Bounded agent run (SAD §10.5): model step → server-authorized tool calls → repeat, stopping at
 * the first exhausted budget, a final answer, a failure or cancellation. The result is always
 * `completed_unverified` at best: acceptance is a human decision.
 */
export async function agentRun(token: string): Promise<Outcome | 'already-finished'> {
  let ctx;
  try {
    ctx = await store.startRun(token);
  } catch (e) {
    if (isCancellation(e)) throw e;
    // Could not even start (e.g. model route unavailable): record it rather than leave it queued.
    await CancellationScope.nonCancellable(() =>
      store.finishRun({
        token,
        seq: 2,
        outcome: 'failed',
        usage: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 },
        reason: failureMessage(e),
      }),
    );
    return 'failed';
  }
  if (ctx.terminal) return 'already-finished';

  let seq = ctx.nextSeq;
  const usage: RunUsage = {
    steps: 0,
    toolCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    costMicros: 0,
  };
  // Index into the run's ordered routes; a fallback moves it forward for later steps too.
  let routeIndex = 0;
  const messages: ChatMessage[] = [...ctx.messages];
  const startedAt = Date.now(); // workflow time: deterministic on replay

  const finish = (outcome: Outcome, extra: { output?: string; reason?: string } = {}) =>
    CancellationScope.nonCancellable(() =>
      store.finishRun({ token, seq, outcome, usage: { ...usage }, ...extra }),
    );

  try {
    if (ctx.coding) {
      const prepSeq = seq;
      seq += 1;
      await code.prepareWorkspace({ token, seq: prepSeq });
    }
    for (;;) {
      const exhausted = exhaustedBudget(usage, ctx.limits, Date.now() - startedAt);
      if (exhausted) {
        await finish('budget_exhausted', { reason: exhausted });
        return 'budget_exhausted';
      }
      // Reserve sequence numbers before awaiting, so an interruption (cancel, failure) can never
      // reuse a number already written by the in-flight activity.
      const modelSeq = seq;
      seq += MODEL_STEP_SEQS;
      const res = await model.modelStep({
        token,
        seq: modelSeq,
        routeIndex,
        messages,
        tools: ctx.tools,
        usage: { ...usage },
      });
      routeIndex = res.routeIndex;
      usage.steps += 1;
      usage.promptTokens += res.promptTokens;
      usage.completionTokens += res.completionTokens;
      usage.costMicros += res.costMicros;
      messages.push({ role: 'assistant', content: res.content, toolCalls: res.toolCalls });

      if (res.toolCalls.length === 0) {
        let output = res.content || '(the agent returned no text)';
        if (ctx.coding) {
          const publishSeq = seq;
          seq += 2;
          const pr = await code.publishChanges({
            token,
            seq: publishSeq,
            taskTitle: ctx.taskTitle,
          });
          output += pr
            ? `\n\nPull request: ${pr.url} (sandbox tests ${pr.testsPassed === null ? 'previously recorded' : pr.testsPassed ? 'passed' : 'FAILED'}).`
            : '\n\nNo files were changed, so no pull request was opened.';
        }
        await finish('completed_unverified', { output });
        return 'completed_unverified';
      }
      for (const call of res.toolCalls) {
        const callBudget = toolCallBudgetExhausted(usage, ctx.limits);
        if (callBudget) {
          await finish('budget_exhausted', { reason: callBudget });
          return 'budget_exhausted';
        }
        const toolSeq = seq;
        seq += 3;
        const r = await store.runTool({
          token,
          seq: toolSeq,
          call,
          effectiveTools: ctx.effectiveTools,
        });
        usage.toolCalls += 1;
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content: r.content });
      }
    }
  } catch (e) {
    if (isCancellation(e)) {
      await finish('cancelled', { reason: 'cancelled by a person' });
      throw e;
    }
    await finish('failed', { reason: failureMessage(e) });
    return 'failed';
  }
}
