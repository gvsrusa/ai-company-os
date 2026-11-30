import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  isCancellation,
  patched,
  proxyActivities,
  sleep,
} from '@temporalio/workflow';
import {
  ambiguousToolBatch,
  exhaustedBudget,
  filteredAnswer,
  incompleteAnswer,
  MODEL_STEP_ATTEMPTS,
  MODEL_STEP_SEQS,
  NO_READ_CYCLE,
  NO_READ_STREAK,
  NO_REFUSAL_STREAK,
  nextReadCycle,
  nextReadStreak,
  nextRefusalStreak,
  oversizedToolBatch,
  READ_CORRECTION_AT,
  READ_CYCLE_CORRECTION_AT,
  READ_CYCLE_STOP_AT,
  READ_STOP_AT,
  readCorrection,
  readCycleCorrection,
  readCyclePath,
  readCycleStopReason,
  readStopReason,
  REFUSAL_CORRECTION_AT,
  REFUSAL_STOP_AT,
  refusalCorrection,
  refusalStopReason,
  tokensOverLimit,
  toolCallBudgetExhausted,
  type ReadCycle,
  type ReadStreak,
  type RefusalStreak,
  type RunUsage,
  type ToolRefusal,
  type WorkspaceRead,
} from '@aicos/agent-runtime/policy';
import {
  HOSTED_MODEL_INPUT_MAX_BYTES,
  HOSTED_PAYLOAD_OVERHEAD_BYTES,
  indispensable,
  jsonBytes,
  modelWindow,
  type WindowShape,
} from '@aicos/agent-runtime/window';
import { POOL_JOB_MAX_BYTES } from '@aicos/domain';
import type { Activities, Outcome, PoolStepNext, StepResult } from './activities.js';
import type { PoolModelInput, PoolPrepareInput, PoolPublishInput } from './pool-contract.js';
import type { Unchanged } from './required-change.js';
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

/**
 * ADR-0092: one absolute deadline and the effect fence. Gated by a patch marker so workflows
 * started before it replay exactly as recorded; every new workflow takes the new branch.
 */
const RUN_FENCE_PATCH = 'run-deadline-and-cancel-fence-v1';
/**
 * ADR-0097: an answer the provider cut off at its output limit, or one with neither text nor a
 * tool call, ends the run failed before any of its tools run or anything is published. Gated so
 * that histories recorded before it replay as recorded.
 */
const INCOMPLETE_ANSWER_PATCH = 'incomplete-model-answer-v1';
/**
 * ADR-0102: a model answer that takes the run over its token limit starts nothing: none of its
 * tool calls, no publication. Gated so that histories recorded before it replay as recorded.
 */
const TOKEN_LIMIT_PATCH = 'post-response-token-limit-v1';
/**
 * ADR-0113: an answer the provider explicitly marked `content_filter` ends the run failed before
 * any of its tool calls runs or anything is published, even when text or a valid tool call
 * survived the filter. Gated so that histories recorded before it (where such an answer was acted
 * on) replay as recorded.
 */
const CONTENT_FILTER_PATCH = 'provider-content-filter-v1';
/**
 * ADR-0122: a run started with the final-test repair option gets its first repairable failing
 * pre-publication report back once, in the same loop (same workspace, route, pool, deadline and
 * remaining limits), before it publishes. Gated so that histories recorded before it replay as
 * recorded (they never offered a repair).
 */
const TEST_REPAIR_PATCH = 'final-test-repair-v1';
/**
 * ADR-0132: a workspace operation whose working copy the pool reported lost is recovered in ONE
 * job: the worker that takes it rebuilds the copy from the run's records and runs the operation
 * (instead of a preparation and a retry that two workers of one pool could split). Gated so that
 * histories recorded before it (prepare, then the tool again) replay as recorded.
 */
const SAME_WORKER_RECOVERY_PATCH = 'pool-same-worker-recovery-v1';
/**
 * ADR-0137: a private run's model call carries a bounded conversation (pinned instructions and
 * brief, a kept repair request, recent complete turns; older workspace exchanges shortened to
 * factual records or left out), measured for the actual route and its fallback; a step whose
 * indispensable job cannot fit fails before any spend is held. Gated so that histories recorded
 * before it (every call carried the whole conversation) replay as recorded.
 */
const BOUNDED_WINDOW_PATCH = 'pool-bounded-model-window-v1';
/**
 * ADR-0137: the same deterministic workspace refusal in consecutive complete batches earns one
 * correction, and a third such batch ends the run. Gated so that histories recorded before it
 * (which ran until a general budget expired) replay as recorded.
 */
const REPEATED_REFUSAL_PATCH = 'repeated-tool-refusal-v1';
/**
 * ADR-0147: a hosted run's model step carries the same bounded conversation, measured as the
 * whole serialized activity input before the activity is scheduled; a step whose indispensable
 * input cannot fit schedules nothing (no model request, no spend reservation). Gated so that
 * hosted histories recorded before it (every step carried the whole conversation) replay as
 * recorded.
 */
const HOSTED_WINDOW_PATCH = 'hosted-bounded-model-window-v1';
/**
 * ADR-0169: the same complete batch of successful workspace reads of unchanged pages in
 * consecutive turns earns one correction, and a third such batch ends the run (hosted and
 * private alike). Gated so that histories recorded before it (which read until a general budget
 * expired) replay as recorded.
 */
const REPEATED_READ_PATCH = 'repeated-workspace-read-v1';
/**
 * ADR-0177: complete read-only batches alternating between the same two unchanged pages
 * (`A B A B`) earn one correction naming both, and completing the same cycle again ends the run
 * (or the repair attempt, by the run's publication choice). Gated so that histories recorded
 * before it (which went on alternating) replay as recorded.
 */
const READ_CYCLE_PATCH = 'workspace-read-cycle-v1';
/**
 * ADR-0179: a run started with "repository change required" whose final answer leaves no net
 * change gets that report back once, in the same loop (same workspace, route, pool, deadline and
 * remaining limits), while a model step and a tool call remain. Decided once per workflow, right
 * after the start, and only for such runs: histories recorded before it (and every run without
 * the choice) never offered a correction and replay as recorded.
 */
const REQUIRED_CHANGE_PATCH = 'required-repository-change-v1';
/**
 * ADR-0184: a model answer whose tool calls do not each have their own call ID ends the run
 * failed before the first of them runs and before anything is published (hosted and private
 * alike; the step's usage is already recorded). Gated so that histories recorded before it
 * (where such a batch ran call by call) replay as recorded.
 */
const UNIQUE_CALL_IDS_PATCH = 'unique-tool-call-ids-v1';
/**
 * ADR-0189: a model answer with more tool calls than the run has left runs none of them (hosted
 * and private alike), checked once after the answer is validated and its usage recorded; during
 * a repair the workspace from before it is finalized through the usual test and publication
 * gates. Gated so that histories recorded before it (where such a batch ran call by call until
 * the per-call check stopped it) replay as recorded.
 */
const TOOL_BATCH_FIT_PATCH = 'tool-batch-fits-allowance-v1';
/** The largest window record a hosted step carries (measured with the input it goes in). */
const WINDOW_RECORD_MAX = {
  messages: 999_999_999,
  fullMessages: 999_999_999,
  bytes: 999_999_999_999_999,
  fullBytes: 999_999_999_999_999,
  shortenedTurns: 999_999_999,
  omittedTurns: 999_999_999,
};
/** ADR-0137: the step's indispensable conversation cannot fit one private model job. */
class ModelJobTooLarge extends Error {
  constructor(
    readonly reason: string,
    readonly info: { bytes: number; limitBytes: number; messages: number },
  ) {
    super(reason);
  }
}
const RUN_CANCEL_REQUESTED = 'RunCancelRequested';
const RUN_DEADLINE_PASSED = 'RunDeadlinePassed';
const failureType = (e: unknown): string | undefined => {
  const cause = e instanceof ActivityFailure ? e.cause : e;
  return cause instanceof ApplicationFailure ? (cause.type ?? undefined) : undefined;
};
const durationReason = (seconds: number) => `duration limit of ${seconds}s reached`;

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
  /** Absolute run deadline (workflow time, epoch ms); null on workflows started before it. */
  deadline: number | null;
  /** ADR-0137: what the bounded conversation must keep; null: send it whole (older histories). */
  window: WindowShape | null;
}): Promise<StepResult> {
  const shape = input.window;
  const minimal = shape ? indispensable(input.messages, shape, input.tools) : null;
  for (let attempt = 1; ; attempt += 1) {
    const plan = await store.poolStepPlan({
      token: input.token,
      seq: input.seq,
      attempt,
      routeIndex: input.routeIndex,
      messages: input.messages.length,
      usage: input.usage,
      ...(minimal ? { window: minimal } : {}),
    });
    if (plan.tooLarge) {
      const { reason, ...info } = plan.tooLarge;
      throw new ModelJobTooLarge(reason, info);
    }
    let target = { route: plan.route, routeIndex: plan.routeIndex, endpoint: plan.endpoint };
    // ADR-0119: the platform's output allowance for this step goes with the call and with its
    // fallback. A plan recorded before it has none (replayed histories send what they sent).
    const allowance =
      typeof plan.maxOutputTokens === 'number' ? { maxOutputTokens: plan.maxOutputTokens } : {};
    let next: PoolStepNext | undefined;
    for (const call of [1, 2] as const) {
      const job = {
        tenantId: plan.tenantId,
        runId: plan.runId,
        route: target.route,
        endpoint: target.endpoint,
        messages: input.messages,
        tools: input.tools,
        ...allowance,
      };
      if (shape) {
        // ADR-0137: measured for this call's own route and endpoint (a fallback's differ).
        const w = modelWindow({
          ...shape,
          messages: input.messages,
          fixedBytes: jsonBytes({ ...job, messages: [] }),
          limitBytes: POOL_JOB_MAX_BYTES,
        });
        if (!w.ok)
          throw new ModelJobTooLarge(
            `model_job_too_large: the smallest conversation this model step can send on ${target.route} makes the private worker job ${w.bytes} bytes, more than its limit of ${POOL_JOB_MAX_BYTES} bytes; nothing was sent to the model`,
            { bytes: w.bytes, limitBytes: POOL_JOB_MAX_BYTES, messages: w.messages },
          );
        job.messages = w.messages;
      }
      const outcome = await poolModelCall(input.token, input.seq, job);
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
    const backoff = 2000 * 2 ** (attempt - 1);
    // A backoff that would end at or after the deadline is not waited out (ADR-0092).
    if (input.deadline !== null && Date.now() + backoff >= input.deadline)
      throw ApplicationFailure.nonRetryable(
        `run_deadline_passed: the next attempt would start after the run's time limit (${reason})`,
        RUN_DEADLINE_PASSED,
      );
    await sleep(backoff);
  }
}

/**
 * ADR-0147: the hosted model step's input with a bounded conversation (the ADR-0137 window over
 * the whole serialized activity input, tools, envelope token, usage, the window record and the
 * payload overhead included), and the record of what was shortened or left out. Throws
 * ModelJobTooLarge, before anything is scheduled, when even the indispensable messages (pinned
 * instructions and brief, kept repair requests, the latest turn, a note) cannot fit.
 */
function hostedStepInput<T extends { messages: ChatMessage[] }>(
  input: T,
  /** The run's first messages (instructions and brief), always sent as they are. */
  pinned: number,
  keep: readonly number[],
): T & { window: typeof WINDOW_RECORD_MAX } {
  const fixedBytes =
    jsonBytes({ ...input, messages: [], window: WINDOW_RECORD_MAX }) +
    HOSTED_PAYLOAD_OVERHEAD_BYTES;
  const w = modelWindow({
    pinned,
    keep,
    messages: input.messages,
    fixedBytes,
    limitBytes: HOSTED_MODEL_INPUT_MAX_BYTES,
    maxMessages: Number.MAX_SAFE_INTEGER,
    transport: 'hosted',
  });
  if (!w.ok)
    throw new ModelJobTooLarge(
      `model_input_too_large: the smallest conversation this model step can send (the instructions, the run brief, any repair request and the latest turn) makes the model request ${w.bytes} bytes, more than its limit of ${HOSTED_MODEL_INPUT_MAX_BYTES} bytes; nothing was sent to the model`,
      { bytes: w.bytes, limitBytes: HOSTED_MODEL_INPUT_MAX_BYTES, messages: w.messages },
    );
  return {
    ...input,
    messages: w.messages,
    window: {
      messages: w.messages.length,
      fullMessages: w.fullMessages,
      bytes: w.bytes,
      fullBytes: w.fullBytes,
      shortenedTurns: w.shortenedTurns,
      omittedTurns: w.omittedTurns,
    },
  };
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
    // ADR-0092: cancellation committed before the workflow took the run: it ends cancelled.
    const cancelled = failureType(e) === RUN_CANCEL_REQUESTED && patched(RUN_FENCE_PATCH);
    // Could not even start (e.g. model route unavailable): record it rather than leave it queued.
    await CancellationScope.nonCancellable(() =>
      store.finishRun({
        token,
        seq: 2,
        outcome: cancelled ? 'cancelled' : 'failed',
        usage: { steps: 0, toolCalls: 0, promptTokens: 0, completionTokens: 0, costMicros: 0 },
        reason: cancelled ? 'cancelled by a person' : failureMessage(e),
      }),
    );
    return cancelled ? 'cancelled' : 'failed';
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
  // ADR-0092: one absolute deadline from the run's execution start, the database's (recorded in
  // startRun's result, so replay, retries and backoff all see the same one).
  const fence = patched(RUN_FENCE_PATCH);
  const deadline = fence
    ? (ctx.deadlineAt ?? startedAt + ctx.limits.maxDurationSeconds * 1000)
    : null;
  // ADR-0137: decided once per workflow, at the same point on every replay.
  const bounded = ctx.pool ? patched(BOUNDED_WINDOW_PATCH) : false;
  // ADR-0147: hosted runs, decided once per workflow at the same point on every replay.
  const hostedBounded = ctx.pool ? false : patched(HOSTED_WINDOW_PATCH);
  const refusalCutoff = patched(REPEATED_REFUSAL_PATCH);
  const readCutoff = patched(REPEATED_READ_PATCH);
  const cycleCutoff = patched(READ_CYCLE_PATCH);
  // ADR-0179: only runs pinned with the choice ever record the marker.
  const changeCheck = ctx.requireChange === true ? patched(REQUIRED_CHANGE_PATCH) : false;
  /** ADR-0179: the run's one correction of an empty deliverable was given. */
  let corrected = false;
  /** Conversation positions the bounded window always keeps (repair requests). */
  const keep: number[] = [];
  let streak: RefusalStreak = NO_REFUSAL_STREAK;
  let reading: ReadStreak = NO_READ_STREAK;
  let cycling: ReadCycle = NO_READ_CYCLE;
  const elapsed = () =>
    deadline === null
      ? Date.now() - startedAt
      : ctx.limits.maxDurationSeconds * 1000 - (deadline - Date.now());
  const expired = () => deadline !== null && Date.now() >= deadline;

  const finish = (
    outcome: Outcome,
    extra: {
      output?: string;
      reason?: string;
      incomplete?: { kind: 'truncated' | 'empty' | 'filtered'; finishReason: string | null };
      tokenLimit?: { limit: number; used: number };
      repeatedRefusal?: { tool: string; code: string; seqs: number[] };
      repeatedRead?: { tool: string; path: string; seqs: number[] };
      jobTooLarge?: { bytes: number; limitBytes: number; messages: number };
      /** ADR-0184: the calls of the answer that ended the run sharing one ID (positions). */
      ambiguousToolCalls?: { calls: number; positions: number[][] };
      /** ADR-0189: the answer that ended the run asked for more tool calls than were left. */
      oversizedToolBatch?: { requested: number; remaining: number; limit: number };
      /** ADR-0184: the event that decided an empty-change or withheld ending (same run). */
      decidedBy?: { kind: 'repositoryChangeMissing' | 'publicationWithheld'; seq: number };
    } = {},
  ) =>
    CancellationScope.nonCancellable(() =>
      store.finishRun({ token, seq, outcome, usage: { ...usage }, ...extra }),
    );

  const pool = ctx.pool ?? null;
  // Pool runs: a working copy lost on the pool (restart) is rebuilt from the recorded writes.
  // The results are untrusted data, re-validated by the record activities.
  const withWorkingCopy = async (
    seqOf: number,
    fn: () => Promise<unknown>,
    /** ADR-0132: the same operation as one rebuild-and-run job; null: prepare separately. */
    recover?: () => Promise<{ recovered: unknown } | null>,
  ) => {
    const first = await fn();
    const lost =
      typeof first === 'object' &&
      first !== null &&
      (first as { status?: unknown }).status === 'lost';
    if (!lost || !pool) return first;
    if (recover && patched(SAME_WORKER_RECOVERY_PATCH)) {
      const r = await recover();
      if (r) return r.recovered;
    }
    await poolPrepare(token, seqOf, await store.poolWorkspacePlan({ token }));
    return fn();
  };

  type Published = { url: string; testsPassed: boolean | null } | null;
  /** ADR-0169: the final tests did not pass; nothing was written to the repository. */
  type Withheld = { withheld: { reason: string } };
  /** ADR-0179: the run must change the repository and its final files change nothing. */
  type NoChange = { unchanged: Unchanged };
  /**
   * One publication attempt (two sequence numbers); `repair`: the one repair may be offered;
   * `correct` (ADR-0179): the one correction of an empty deliverable may be offered.
   */
  /** ADR-0184: the latest publication attempt's decision event (its sequence + 1). */
  let decisionSeq: number | null = null;
  const publish = async (
    repair: boolean,
    correct = false,
  ): Promise<Published | Withheld | NoChange | { repair: { message: string } }> => {
    const publishSeq = seq;
    seq += 2;
    // Both publication paths record an empty change or a withholding at the attempt's sequence
    // + 1; a workflow without the fence (older histories) may not pin the pool plan's sequence.
    decisionSeq = fence ? publishSeq + 1 : null;
    const ask = { ...(repair ? { repair: true } : {}), ...(correct ? { correct: true } : {}) };
    if (!pool)
      return code.publishChanges({ token, seq: publishSeq, taskTitle: ctx.taskTitle, ...ask });
    const plan = await store.poolPublishPlan({
      token,
      taskTitle: ctx.taskTitle,
      ...(fence ? { seq: publishSeq } : {}),
      ...ask,
    });
    if ('existing' in plan) return { url: plan.existing.url, testsPassed: null };
    if ('nothing' in plan) return null;
    if ('repair' in plan) return plan;
    if ('withheld' in plan) return plan;
    if ('unchanged' in plan) return plan;
    const result = await withWorkingCopy(publishSeq, () =>
      poolPublish(token, publishSeq, plan.publish),
    );
    return store.poolPublishRecord({
      token,
      seq: publishSeq,
      plan: plan.publish,
      result,
      ...(correct ? { correct: true } : {}),
    });
  };
  /** ADR-0179: the run ends failed with the agent's explanation; nothing was published. */
  const endUnchanged = async (output: string, u: NoChange, extra: Parameters<typeof finish>[1]) => {
    await finish('failed', {
      ...extra,
      ...(decisionSeq !== null
        ? { decidedBy: { kind: 'repositoryChangeMissing' as const, seq: decisionSeq } }
        : {}),
      output: `${output}\n\nNo repository change was made, so nothing was published and the task did not go to review.`,
      reason: u.unchanged.reason,
    });
    return 'failed' as const;
  };
  // ADR-0122: the final answer that the failing report was returned for (null: no repair yet).
  let repairOf: string | null = null;
  const prLine = (pr: Published) =>
    pr
      ? `\n\nPull request: ${pr.url} (sandbox tests ${pr.testsPassed === null ? 'previously recorded' : pr.testsPassed ? 'passed' : 'FAILED'}${repairOf !== null && pr.testsPassed !== null ? ' after one repair attempt' : ''}).`
      : '\n\nNo files were changed, so no pull request was opened.';
  /** ADR-0169: the run ends with the withheld report (its reason) and nothing published. */
  const endWithheld = async (output: string, w: Withheld, extra: Parameters<typeof finish>[1]) => {
    await finish('failed', {
      ...extra,
      ...(decisionSeq !== null
        ? { decidedBy: { kind: 'publicationWithheld' as const, seq: decisionSeq } }
        : {}),
      output: `${output}\n\nThe final tests did not pass, so nothing was published: this run publishes only if they pass.`,
      reason: w.withheld.reason,
    });
    return 'failed' as const;
  };
  /**
   * ADR-0122: the repair ran out of allowance (not time): the workspace is published as it
   * stands, with its own test result; the run is not offered another repair. ADR-0169: unless
   * the run publishes only if the final tests pass and they did not.
   */
  const endRepair = async (
    answer: string,
    reason: string,
    extra: Parameters<typeof finish>[1] = {},
  ): Promise<Outcome> => {
    const pr = (await publish(false)) as Published | Withheld | NoChange;
    const stopped = `${answer}\n\nThe repair attempt stopped before the agent finished it (${reason})`;
    if (pr && 'withheld' in pr) return endWithheld(`${stopped}.`, pr, extra);
    if (pr && 'unchanged' in pr) return endUnchanged(`${stopped}.`, pr, extra);
    await finish('completed_unverified', {
      ...extra,
      output: `${stopped}; the workspace was published as it stands.${prLine(pr)}`,
    });
    return 'completed_unverified' as const;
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
      const exhausted = exhaustedBudget(usage, ctx.limits, elapsed());
      if (exhausted) {
        if (repairOf !== null && !expired()) return await endRepair(repairOf, exhausted);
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
      const res = pool
        ? await poolModelStep({
            ...stepInput,
            deadline,
            window: bounded ? { pinned: ctx.messages.length, keep: [...keep] } : null,
          })
        : await model.modelStep(
            hostedBounded ? hostedStepInput(stepInput, ctx.messages.length, keep) : stepInput,
          );
      routeIndex = res.routeIndex;
      usage.steps += 1;
      usage.promptTokens += res.promptTokens;
      usage.completionTokens += res.completionTokens;
      usage.costMicros += res.costMicros;
      messages.push({ role: 'assistant', content: res.content, toolCalls: res.toolCalls });
      // ADR-0092: an answer that arrives after the deadline starts nothing more: no publication,
      // no tool. Its usage is already recorded with the step.
      if (expired()) {
        await finish('budget_exhausted', { reason: durationReason(ctx.limits.maxDurationSeconds) });
        return 'budget_exhausted';
      }
      // ADR-0102: an answer over the token limit is not acted on. Its usage (the served route's,
      // after any fallback) is already recorded with the step; earlier tool results and workspace
      // writes stay as recorded evidence. Exactly at the limit the answer still counts: a final
      // answer finishes, a tool batch runs, and the next model step is refused (exhaustedBudget).
      const overLimit = tokensOverLimit(usage, ctx.limits);
      if (overLimit && patched(TOKEN_LIMIT_PATCH)) {
        // ADR-0122: the over-limit answer is not acted on; the workspace from before it is.
        if (repairOf !== null) return await endRepair(repairOf, overLimit.reason);
        await finish('budget_exhausted', {
          reason: overLimit.reason,
          tokenLimit: { limit: overLimit.limit, used: overLimit.used },
        });
        return 'budget_exhausted';
      }
      // ADR-0113: an explicit provider content-filter outcome, after the deadline and token
      // limit (their precedence is unchanged) and before the ADR-0097 check, so a filtered empty
      // answer is reported as filtered. Usage and earlier evidence stay as recorded.
      const filtered = filteredAnswer(res);
      if (filtered && patched(CONTENT_FILTER_PATCH)) {
        await finish('failed', {
          reason: filtered.reason,
          incomplete: { kind: filtered.kind, finishReason: filtered.finishReason },
        });
        return 'failed';
      }
      // ADR-0097: checked before the first tool of the batch and before any publication. The
      // step's usage is already recorded; earlier tool results and workspace writes stay as
      // recorded evidence.
      const incomplete = incompleteAnswer(res);
      if (incomplete && patched(INCOMPLETE_ANSWER_PATCH)) {
        await finish('failed', {
          reason: incomplete.reason,
          incomplete: { kind: incomplete.kind, finishReason: incomplete.finishReason },
        });
        return 'failed';
      }
      // ADR-0184: the whole batch is judged before its first tool and before any publication;
      // only call positions are recorded (no IDs, no arguments). Usage is already recorded.
      const ambiguous = ambiguousToolBatch(res.toolCalls);
      if (ambiguous && patched(UNIQUE_CALL_IDS_PATCH)) {
        await finish('failed', {
          reason: ambiguous.reason,
          ambiguousToolCalls: { calls: ambiguous.calls, positions: ambiguous.positions },
        });
        return 'failed';
      }
      // ADR-0189: the whole batch must fit the remaining tool-call allowance before its first
      // call runs (after the ID check, which decides first). Usage is already recorded; the
      // per-call deadline and cancellation checks below still apply to a batch that fits.
      const oversized = oversizedToolBatch(res.toolCalls.length, usage, ctx.limits);
      if (oversized && patched(TOOL_BATCH_FIT_PATCH)) {
        const { reason, ...counts } = oversized;
        if (repairOf !== null)
          return await endRepair(repairOf, reason, { oversizedToolBatch: counts });
        await finish('budget_exhausted', { reason, oversizedToolBatch: counts });
        return 'budget_exhausted';
      }

      if (res.toolCalls.length === 0) {
        let output = res.content || '(the agent returned no text)';
        if (ctx.coding) {
          const allowance =
            exhaustedBudget(usage, ctx.limits, elapsed()) === null &&
            toolCallBudgetExhausted(usage, ctx.limits) === null;
          // ADR-0122: offered once, only while a model step and a tool call remain.
          const offer =
            ctx.testRepair === true && repairOf === null && allowance && patched(TEST_REPAIR_PATCH);
          // ADR-0179: likewise the one correction of an empty deliverable.
          const correct = changeCheck && !corrected && allowance;
          const pr = await publish(offer, correct);
          if (pr && 'repair' in pr) {
            repairOf = output;
            keep.push(messages.length);
            messages.push({ role: 'user', content: pr.repair.message });
            streak = NO_REFUSAL_STREAK;
            reading = NO_READ_STREAK;
            cycling = NO_READ_CYCLE;
            continue;
          }
          if (pr && 'withheld' in pr) return await endWithheld(output, pr, {});
          if (pr && 'unchanged' in pr) {
            if (correct && pr.unchanged.correction !== null) {
              corrected = true;
              keep.push(messages.length);
              messages.push({ role: 'user', content: pr.unchanged.correction });
              streak = NO_REFUSAL_STREAK;
              reading = NO_READ_STREAK;
              cycling = NO_READ_CYCLE;
              continue;
            }
            return await endUnchanged(output, pr, {});
          }
          output += prLine(pr);
        }
        await finish('completed_unverified', { output });
        return 'completed_unverified';
      }
      const batch: ({ refusal: ToolRefusal; seq: number } | null)[] = [];
      /** ADR-0169: each call's successful workspace read (null: anything else). */
      const reads: ({ read: WorkspaceRead; seq: number } | null)[] = [];
      for (const call of res.toolCalls) {
        // ADR-0092: a tool never starts at or after the deadline, even mid-batch.
        if (expired()) {
          await finish('budget_exhausted', {
            reason: durationReason(ctx.limits.maxDurationSeconds),
          });
          return 'budget_exhausted';
        }
        const callBudget = toolCallBudgetExhausted(usage, ctx.limits);
        if (callBudget) {
          if (repairOf !== null) return await endRepair(repairOf, callBudget);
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
        let refusal = r.refusal;
        let read = r.read;
        if (r.delegate && pool) {
          // An allowed workspace tool of a pool run: executed on the pool, recorded here.
          const delegate = r.delegate;
          const kind = delegate.name === 'run_tests' ? 'run_tests' : 'workspace_tool';
          const result = await withWorkingCopy(
            toolSeq,
            () => poolWork.poolJob({ token, seq: toolSeq, kind, input: delegate }),
            async () => {
              // At most one recovery job per call: a second loss is a failed result.
              const plan = await store.poolRecoveryPlan({ token, seq: toolSeq, delegate });
              if ('legacy' in plan) return null;
              return {
                recovered: await poolWork.poolJob({
                  token,
                  seq: toolSeq,
                  kind,
                  input: plan.recovery,
                }),
              };
            },
          );
          const recorded = await store.poolToolRecord({
            token,
            seq: toolSeq,
            name: delegate.name,
            arguments: delegate.arguments,
            result,
          });
          content = recorded.content;
          refusal = recorded.refusal;
          read = recorded.read;
        }
        usage.toolCalls += 1;
        messages.push({ role: 'tool', toolCallId: call.id, name: call.name, content });
        batch.push(refusal ? { refusal, seq: toolSeq + 2 } : null);
        reads.push(read ? { read, seq: toolSeq + 2 } : null);
      }
      // ADR-0137: judged on the complete batch, so a successful sibling resets the streak.
      if (refusalCutoff) {
        streak = nextRefusalStreak(streak, batch);
        if (streak.count >= REFUSAL_STOP_AT && streak.refusal) {
          const reason = refusalStopReason(streak);
          if (repairOf !== null) return await endRepair(repairOf, reason);
          await finish('failed', {
            reason,
            repeatedRefusal: {
              tool: streak.refusal.tool,
              code: streak.refusal.code,
              seqs: streak.seqs,
            },
          });
          return 'failed';
        }
        if (streak.count === REFUSAL_CORRECTION_AT)
          messages.push({ role: 'user', content: refusalCorrection(streak) });
      }
      // ADR-0169: judged on the complete batch: another tool, a write, a different page or
      // revision resets it. The same decision for hosted and private results (both recorded).
      if (readCutoff) {
        reading = nextReadStreak(reading, reads);
        if (reading.count >= READ_STOP_AT) {
          const reason = readStopReason(reading);
          const repeatedRead = {
            tool: 'workspace_read',
            path: reading.reads[0]?.path ?? '',
            seqs: reading.seqs,
          };
          // During a repair the run's publication choice decides what happens to its files.
          if (repairOf !== null) return await endRepair(repairOf, reason, { repeatedRead });
          await finish('failed', { reason: `${reason} Nothing was published.`, repeatedRead });
          return 'failed';
        }
        if (reading.count === READ_CORRECTION_AT)
          messages.push({ role: 'user', content: readCorrection(reading) });
      }
      // ADR-0177: the same complete batches, judged on the alternation of the last few. A batch
      // repeated in a row is the streak's case above, so the two never fire on the same batch.
      if (cycleCutoff) {
        cycling = nextReadCycle(cycling, reads);
        if (cycling.window.length >= READ_CYCLE_STOP_AT) {
          const reason = readCycleStopReason(cycling);
          const repeatedRead = {
            tool: 'workspace_read',
            path: readCyclePath(cycling),
            seqs: cycling.window.flatMap((b) => b.seqs),
          };
          if (repairOf !== null) return await endRepair(repairOf, reason, { repeatedRead });
          await finish('failed', { reason: `${reason} Nothing was published.`, repeatedRead });
          return 'failed';
        }
        if (cycling.window.length === READ_CYCLE_CORRECTION_AT)
          messages.push({ role: 'user', content: readCycleCorrection(cycling) });
      }
    }
  } catch (e) {
    if (isCancellation(e)) {
      await finish('cancelled', { reason: 'cancelled by a person' });
      throw e;
    }
    // ADR-0137: nothing was held or dispatched for the step; its measured size is recorded.
    if (e instanceof ModelJobTooLarge) {
      await finish('failed', { reason: e.reason, jobTooLarge: e.info });
      return 'failed';
    }
    if (fence) {
      const type = failureType(e);
      // The effect fence refused the next effect: the committed cancellation decides, whether
      // or not Temporal delivered it.
      if (type === RUN_CANCEL_REQUESTED) {
        await finish('cancelled', { reason: 'cancelled by a person' });
        return 'cancelled';
      }
      // Out of time (refused at the fence, or anything failing once the deadline passed).
      if (type === RUN_DEADLINE_PASSED || expired()) {
        await finish('budget_exhausted', { reason: durationReason(ctx.limits.maxDurationSeconds) });
        return 'budget_exhausted';
      }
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
export { baselineCheck } from './baseline-workflow.js';
