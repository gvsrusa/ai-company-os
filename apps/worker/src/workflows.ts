import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  proxyActivities,
  sleep,
} from '@temporalio/workflow';
import {
  exhaustedBudget,
  MODEL_STEP_ATTEMPTS,
  MODEL_STEP_SEQS,
  toolCallBudgetExhausted,
  type RunUsage,
} from '@aicos/agent-runtime/policy';
import type { Activities, Outcome, PoolStepNext, StepResult } from './activities.js';
import type { PoolModelInput, PoolPrepareInput, PoolPublishInput } from './pool-contract.js';
import type { ChatMessage, ToolSpec } from '@aicos/agent-runtime';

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

/**
 * Private worker pools (RUN-012, ADR-0035, ADR-0046): the workflow and every activity stay on the
 * platform queue. Model, workspace and sandbox work of a pool run is a pool job that the pool
 * leases over HTTPS; the platform activity waits for it with heartbeats. A job no worker of the
 * pool leases within 2 minutes fails the run (pool_offline) instead of waiting. Provider failures
 * come back as data; only a failure the pool calls transient is dispatched again.
 */
const POOL_NON_RETRYABLE = [
  'PoolInputInvalid',
  'PoolTenantMismatch',
  'SecretUnavailable',
  'ProviderError',
  'RepositoryNotReady',
  'PoolOffline',
  'PoolJobExpired',
  'PoolJobCancelled',
  'PoolJobTooLarge',
  'PoolUnavailable',
  'EnvelopeRejected',
  'RunNotFound',
];
const poolDispatch = (maximumAttempts: number, startToCloseTimeout: `${number} minutes`) =>
  proxyActivities<Activities>({
    // Three leases of a renewable 60 s lease, plus the 2-minute pickup window.
    startToCloseTimeout,
    heartbeatTimeout: '30 seconds',
    retry: {
      initialInterval: '2 seconds',
      backoffCoefficient: 2,
      maximumAttempts,
      nonRetryableErrorTypes: POOL_NON_RETRYABLE,
    },
  });
const poolModel = poolDispatch(2, '10 minutes');
const poolWork = poolDispatch(4, '15 minutes');
const poolModelCall = (token: string, seq: number, input: PoolModelInput) =>
  poolModel.poolJob({ token, seq, kind: 'model_step', input });
const poolPrepare = (token: string, seq: number, input: PoolPrepareInput) =>
  poolWork.poolJob({ token, seq, kind: 'prepare_workspace', input });
const poolPublish = (token: string, seq: number, input: PoolPublishInput) =>
  poolWork.poolJob({ token, seq, kind: 'publish', input });

const failureMessage = (e: unknown): string => {
  const cause = e instanceof ActivityFailure ? e.cause : e;
  if (cause instanceof ApplicationFailure) return `${cause.type ?? 'error'}: ${cause.message}`;
  return cause instanceof Error ? cause.message : 'unknown failure';
};

/**
 * One model step of a pool run: plan and record on the platform (database), the call on the pool.
 * Mirrors modelStep: one fallback per attempt within policy, MODEL_STEP_ATTEMPTS attempts with
 * backoff for an unavailable provider, each attempt in its own event slots.
 */
async function poolModelStep(input: {
  token: string;
  seq: number;
  routeIndex: number;
  messages: ChatMessage[];
  tools: ToolSpec[];
  usage: RunUsage;
}): Promise<StepResult> {
  for (let attempt = 1; ; attempt += 1) {
    const plan = await store.poolStepPlan({
      token: input.token,
      seq: input.seq,
      attempt,
      routeIndex: input.routeIndex,
      messages: input.messages.length,
    });
    let target = { route: plan.route, routeIndex: plan.routeIndex, endpoint: plan.endpoint };
    let next: PoolStepNext | undefined;
    for (const call of [1, 2] as const) {
      const outcome = await poolModelCall(input.token, input.seq, {
        tenantId: plan.tenantId,
        runId: plan.runId,
        route: target.route,
        endpoint: target.endpoint,
        messages: input.messages,
        tools: input.tools,
      });
      next = await store.poolStepRecord({
        token: input.token,
        seq: input.seq,
        attempt,
        call,
        route: target.route,
        routeIndex: target.routeIndex,
        outcome,
        usage: input.usage,
      });
      if (!('fallback' in next)) break;
      target = next.fallback;
    }
    if (next && 'done' in next) return next.done;
    const reason = next && 'retry' in next ? next.retry : 'no model result';
    if (attempt >= MODEL_STEP_ATTEMPTS)
      throw ApplicationFailure.nonRetryable(
        `the model stayed unavailable after ${attempt} attempts: ${reason}`,
        'ModelUnavailable',
      );
    await sleep(2000 * 2 ** (attempt - 1));
  }
}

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

  const pool = ctx.pool ?? null;
  // Pool runs: a working copy lost on the pool (restart) is rebuilt from the recorded writes.
  // The results are untrusted data, re-validated by the record activities.
  const withWorkingCopy = async (seqOf: number, fn: () => Promise<unknown>) => {
    const first = await fn();
    const lost =
      typeof first === 'object' &&
      first !== null &&
      (first as { status?: unknown }).status === 'lost';
    if (!lost || !pool) return first;
    await poolPrepare(token, seqOf, await store.poolWorkspacePlan({ token }));
    return fn();
  };

  try {
    if (ctx.coding) {
      const prepSeq = seq;
      seq += 1;
      if (pool) {
        const plan = await store.poolWorkspacePlan({ token });
        const result = await poolPrepare(token, prepSeq, plan);
        await store.poolWorkspacePrepared({ token, seq: prepSeq, result });
      } else {
        await code.prepareWorkspace({ token, seq: prepSeq });
      }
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
      const stepInput = {
        token,
        seq: modelSeq,
        routeIndex,
        messages,
        tools: ctx.tools,
        usage: { ...usage },
      };
      const res = pool ? await poolModelStep(stepInput) : await model.modelStep(stepInput);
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
          let pr: { url: string; testsPassed: boolean | null } | null;
          if (pool) {
            const plan = await store.poolPublishPlan({ token, taskTitle: ctx.taskTitle });
            if ('existing' in plan) pr = { url: plan.existing.url, testsPassed: null };
            else if ('nothing' in plan) pr = null;
            else {
              const result = await withWorkingCopy(publishSeq, () =>
                poolPublish(token, publishSeq, plan.publish),
              );
              pr = await store.poolPublishRecord({
                token,
                seq: publishSeq,
                plan: plan.publish,
                result,
              });
            }
          } else {
            pr = await code.publishChanges({ token, seq: publishSeq, taskTitle: ctx.taskTitle });
          }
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
        let content = r.content;
        if (r.delegate && pool) {
          // An allowed workspace tool of a pool run: executed on the pool, recorded here.
          const delegate = r.delegate;
          const result = await withWorkingCopy(toolSeq, () =>
            poolWork.poolJob({
              token,
              seq: toolSeq,
              kind: delegate.name === 'run_tests' ? 'run_tests' : 'workspace_tool',
              input: delegate,
            }),
          );
          content = (
            await store.poolToolRecord({
              token,
              seq: toolSeq,
              name: delegate.name,
              arguments: delegate.arguments,
              result,
            })
          ).content;
        }
        usage.toolCalls += 1;
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
      }
    }
  } catch (e) {
    if (isCancellation(e)) {
      await finish('cancelled', { reason: 'cancelled by a person' });
      throw e;
    }
    // ADR-0069: the project's monthly limit (or this run's budget) refused the next call before
    // anything was sent: the run stopped at a budget, it did not fail.
    const cause = e instanceof ActivityFailure ? e.cause : e;
    if (cause instanceof ApplicationFailure && cause.type === 'ProjectSpendLimitExceeded') {
      await finish('budget_exhausted', { reason: cause.message });
      return 'budget_exhausted';
    }
    await finish('failed', { reason: failureMessage(e) });
    return 'failed';
  }
}
export { planDraft } from './planning-workflow.js';
