import { randomUUID } from 'node:crypto';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import type { Kysely, Transaction } from 'kysely';
import type { Logger } from 'pino';
import {
  AGENT_RUNTIME_VERSION,
  authorizeToolCall,
  callCostMicros,
  ModelError,
  modelStepSeqs,
  nextFallback,
  parseOpenAICompatibleRoute,
  systemPrompt,
  TOOL_SPECS,
  untrusted,
  verifyEnvelope,
  EnvelopeRejected,
  type ChatMessage,
  type ModelAdapter,
  type ModelResponse,
  type RunLimits,
  type RunUsage,
  type ToolCall,
  type ToolSpec,
  type WorkEnvelope,
  WORKSPACE_TOOLS,
  DESIGN_TOOLS,
  modelTool,
  PULL_REQUEST_TOOLS,
} from '@aicos/agent-runtime';
import {
  knowledgeProvenance,
  searchCatalog,
  searchKnowledge,
  withRunTx,
  type DB,
  type RunEventType,
} from '@aicos/database';
import {
  DEFAULT_ALLOWED_MODEL_ROUTES,
  KNOWLEDGE_KINDS,
  KNOWLEDGE_SCOPE_TYPES,
} from '@aicos/domain';
import type { ModelRegistry } from './models.js';
import {
  codingTarget,
  prepareWorkspace,
  publishChanges,
  submitDesignConcept,
  ToolInputError,
  workspaceTool,
} from './coding.js';
import { requestPullRequestMerge } from './approvals.js';

export type Outcome = 'completed_unverified' | 'failed' | 'cancelled' | 'budget_exhausted';

export interface RunContext {
  terminal: boolean;
  limits: RunLimits;
  tools: ToolSpec[];
  effectiveTools: string[];
  messages: ChatMessage[];
  /** Ordered route candidates recorded on the run (RUN-008). */
  modelRoutes: string[];
  nextSeq: number;
  /** True when the task changes a repository: the workflow prepares a working copy and publishes a PR. */
  coding: boolean;
  taskTitle: string;
}

export interface Deps {
  db: Kysely<DB>;
  envelopeKey: string;
  /** Resolves a model route recorded on the run (and its company endpoint) to an adapter. */
  modelFor: ModelRegistry;
  log: Logger;
}

const PREVIEW = 500;
const preview = (s: string) => (s.length > PREVIEW ? `${s.slice(0, PREVIEW)}…` : s);

function envelope(token: string, key: string): WorkEnvelope {
  try {
    return verifyEnvelope(token, key);
  } catch (e) {
    // A forged, expired or tampered envelope must never be retried into success.
    if (e instanceof EnvelopeRejected)
      throw ApplicationFailure.nonRetryable(
        `work envelope rejected: ${e.message}`,
        'EnvelopeRejected',
      );
    throw e;
  }
}

/** Idempotent: a retried activity re-inserting the same (run, seq) is a no-op. */
async function emit(
  trx: Transaction<DB>,
  env: WorkEnvelope,
  companyId: string,
  seq: number,
  type: RunEventType,
  payload: Record<string, unknown> = {},
) {
  await trx
    .insertInto('run_events')
    .values({
      tenant_id: env.tenantId,
      company_id: companyId,
      run_id: env.runId,
      seq,
      type,
      payload: JSON.stringify(payload),
    })
    .onConflict((oc) => oc.columns(['tenant_id', 'run_id', 'seq']).doNothing())
    .execute();
}

async function runRow(trx: Transaction<DB>, env: WorkEnvelope) {
  const r = await trx
    .selectFrom('agent_runs')
    .selectAll()
    .where('id', '=', env.runId)
    .executeTakeFirst();
  // RLS hides every other run, so "not found" also covers an envelope for a run in another tenant.
  if (!r) throw ApplicationFailure.nonRetryable('run not found for this envelope', 'RunNotFound');
  return r;
}

/** Model step result: the response plus which route served it and what it cost. */
export interface StepResult extends ModelResponse {
  routeIndex: number;
  costMicros: number;
}

const routesOf = (run: { model_routes: string[]; model_provider: string; model_id: string }) =>
  run.model_routes.length ? run.model_routes : [`${run.model_provider}:${run.model_id}`];

/**
 * The adapter for one of the run's routes. An `openai-compatible:<alias>:<model>` route reads its
 * company endpoint through the run-bound policy (only endpoints the run's routes name). The price
 * is the endpoint's for those routes and the adapter's declared one otherwise (RUN-003).
 */
async function adapterFor(
  trx: Transaction<DB>,
  deps: Deps,
  env: WorkEnvelope,
  companyId: string,
  route: string,
): Promise<{ adapter: ModelAdapter; pricing: ModelAdapter['pricing'] }> {
  try {
    const compatible = parseOpenAICompatibleRoute(route);
    const e = compatible
      ? await trx
          .selectFrom('model_endpoints')
          .selectAll()
          .where('company_id', '=', companyId)
          .where('alias', '=', compatible.alias)
          .executeTakeFirst()
      : undefined;
    const endpoint = e
      ? {
          alias: e.alias,
          baseUrl: e.base_url,
          credentialRef: e.credential_ref,
          pricing: {
            promptPer1kMicros: e.price_per_1k_prompt_micros,
            completionPer1kMicros: e.price_per_1k_completion_micros,
          },
        }
      : null;
    const adapter = deps.modelFor(route, { tenantId: env.tenantId, endpoint });
    return { adapter, pricing: endpoint?.pricing ?? adapter.pricing };
  } catch (e) {
    throw ApplicationFailure.nonRetryable(
      `model route ${route} is unavailable: ${(e as Error).message}`,
      'ModelRouteUnavailable',
    );
  }
}

export function createActivities(deps: Deps) {
  const { db, envelopeKey } = deps;

  /** One row per model call for observed routing (RUN-009); never blocks the run. */
  async function recordCall(
    env: WorkEnvelope,
    companyId: string,
    route: string,
    r: { ok: boolean; latencyMs: number; costMicros: number; error?: string },
  ) {
    try {
      await withRunTx(db, env, (trx) =>
        trx
          .insertInto('model_call_stats')
          .values({
            tenant_id: env.tenantId,
            company_id: companyId,
            run_id: env.runId,
            route,
            ok: r.ok,
            latency_ms: Math.max(0, Math.round(r.latencyMs)),
            cost_micros: r.costMicros,
            error: r.ok ? null : (r.error ?? 'failed').slice(0, 200),
          })
          .execute(),
      );
    } catch (e) {
      deps.log.warn({ err: e, runId: env.runId, route }, 'model call statistics not recorded');
    }
  }

  return {
    /** Verifies the envelope, marks the run running, and assembles the bounded context. */
    async startRun(token: string): Promise<RunContext> {
      const env = envelope(token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const base = {
          limits: run.limits,
          effectiveTools: run.effective_tools,
          modelRoutes: routesOf(run),
        };
        if (run.state !== 'queued' && run.state !== 'running')
          return {
            ...base,
            terminal: true,
            tools: [],
            messages: [],
            nextSeq: 0,
            coding: false,
            taskTitle: '',
          };
        const agent = await trx
          .selectFrom('agents')
          .selectAll()
          .where('id', '=', run.agent_id)
          .executeTakeFirstOrThrow();
        const task = await trx
          .selectFrom('tasks')
          .selectAll()
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const coding =
          run.effective_tools.some((t) => WORKSPACE_TOOLS.includes(t)) &&
          task.repository_id !== null;
        if (coding) await codingTarget(trx, task.repository_id, run); // fails the run early if not verified
        const adapterId = (
          await adapterFor(trx, deps, env, run.company_id, base.modelRoutes[0] ?? '')
        ).adapter.id;
        if (run.state === 'queued') {
          await trx
            .updateTable('agent_runs')
            .set({
              state: 'running',
              started_at: new Date(),
              adapter_id: adapterId,
              adapter_version: AGENT_RUNTIME_VERSION,
            })
            .where('id', '=', run.id)
            .execute();
        }
        await emit(trx, env, run.company_id, 1, 'RUN_STARTED', {
          agentVersion: run.agent_version,
          modelRoute: base.modelRoutes[0],
          modelRoutes: base.modelRoutes,
          routing: run.routing,
          adapterVersion: AGENT_RUNTIME_VERSION,
          tools: run.effective_tools,
        });
        const criteria = (task.acceptance_criteria ?? [])
          .map((c, i) => `${i + 1}. ${c}`)
          .join('\n');
        return {
          ...base,
          terminal: false,
          tools: run.effective_tools.flatMap((t) =>
            TOOL_SPECS[t] ? [modelTool(TOOL_SPECS[t])] : [],
          ),
          messages: [
            {
              role: 'system',
              content: systemPrompt(
                { name: agent.name, roleTitle: agent.role_title, instructions: agent.instructions },
                run.effective_tools,
              ),
            },
            {
              role: 'user',
              content: `Task: ${task.title}\n\n${task.description || '(no description)'}\n\nAcceptance criteria:\n${criteria || '(none recorded)'}`,
            },
          ],
          nextSeq: 2,
          coding,
          taskTitle: task.title,
        };
      });
    },

    /**
     * One model step, recorded as MODEL_REQUESTED/COMPLETED with token usage and cost (RUN-005,
     * OPS-002). If the route is unavailable (connection error, timeout, HTTP 5xx or 429), the step
     * falls back once to the next route of the run, only if the company policy allows it, and
     * says so with MODEL_FALLBACK (RUN-008, NFR-010). Refusals (4xx), redirects and malformed
     * responses never fall back. Every failure is recorded as MODEL_FAILED before the step fails.
     * Sequence numbers come from modelStepSeqs: each retry attempt has its own slots, so no
     * attempt's record is swallowed by an earlier one.
     */
    async modelStep(input: {
      token: string;
      seq: number;
      routeIndex: number;
      messages: ChatMessage[];
      tools: ToolSpec[];
      usage: RunUsage;
    }): Promise<StepResult> {
      const env = envelope(input.token, envelopeKey);
      const activity = Context.current();
      const seqs = modelStepSeqs(input.seq, activity.info.attempt);
      const first = await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const routes = routesOf(run);
        const route = routes[input.routeIndex] ?? routes[0] ?? '';
        const { adapter, pricing } = await adapterFor(trx, deps, env, run.company_id, route);
        await emit(trx, env, run.company_id, seqs.requested, 'MODEL_REQUESTED', {
          route,
          provider: adapter.provider,
          model: adapter.model,
          adapter: adapter.id,
          messages: input.messages.length,
        });
        return { companyId: run.company_id, routes, route, adapter, pricing };
      });
      const { companyId, routes } = first;
      const failed = (seq: number, payload: Record<string, unknown>) =>
        withRunTx(db, env, (trx) => emit(trx, env, companyId, seq, 'MODEL_FAILED', payload));
      const reasonOf = (e: unknown) =>
        e instanceof ModelError || e instanceof ApplicationFailure
          ? e.message
          : 'model call failed';

      const attempt = async (a: {
        route: string;
        adapter: ModelAdapter;
        pricing: ModelAdapter['pricing'];
      }) => {
        const started = Date.now();
        // Heartbeats let Temporal detect a dead worker quickly and deliver cancellation, which
        // aborts the in-flight model request.
        const beat = setInterval(() => activity.heartbeat(), 5000);
        try {
          const res = await a.adapter.chat({
            messages: input.messages,
            tools: input.tools,
            timeoutMs: 150_000,
            signal: activity.cancellationSignal,
          });
          const priced = a.pricing.promptPer1kMicros > 0 || a.pricing.completionPer1kMicros > 0;
          if (priced && res.usageReported === false)
            throw new ModelError(
              'model endpoint reported no token usage, so a priced route cannot be metered',
              false,
            );
          const costMicros = callCostMicros(res, a.pricing);
          await recordCall(env, companyId, a.route, {
            ok: true,
            latencyMs: Date.now() - started,
            costMicros,
          });
          return { res, costMicros };
        } catch (e) {
          if (!activity.cancellationSignal.aborted)
            await recordCall(env, companyId, a.route, {
              ok: false,
              latencyMs: Date.now() - started,
              costMicros: 0,
              error: reasonOf(e),
            });
          throw e;
        } finally {
          clearInterval(beat);
        }
      };
      const permanent = (e: unknown) => {
        if (e instanceof ModelError && !e.transient)
          return ApplicationFailure.nonRetryable(e.message, 'PermanentModelError');
        return e;
      };

      let index = routes.indexOf(first.route);
      let served = first.route;
      let out: { res: ModelResponse; costMicros: number };
      try {
        out = await attempt(first);
      } catch (e) {
        if (activity.cancellationSignal.aborted) throw e;
        if (!(e instanceof ModelError) || !e.transient) {
          await failed(seqs.first, { route: first.route, error: reasonOf(e) });
          throw permanent(e);
        }
        // The provider is unavailable: at most one fallback per step, within the policy.
        const next = await withRunTx(db, env, async (trx) => {
          const policy = await trx
            .selectFrom('execution_policies')
            .select('allowed_model_routes')
            .where('company_id', '=', companyId)
            .executeTakeFirst();
          const decision = nextFallback(
            routes,
            index,
            policy?.allowed_model_routes ?? DEFAULT_ALLOWED_MODEL_ROUTES,
          );
          if (!decision.fallback) {
            await emit(trx, env, companyId, seqs.first, 'MODEL_FAILED', {
              route: first.route,
              error: e.message,
              fallback: decision.reason,
            });
            return { retry: true as const };
          }
          let target;
          try {
            target = await adapterFor(trx, deps, env, companyId, decision.route);
          } catch (unresolvable) {
            const failure = unresolvable as ApplicationFailure;
            await emit(trx, env, companyId, seqs.first, 'MODEL_FAILED', {
              route: first.route,
              error: e.message,
              fallback: `the next route ${decision.route} cannot be used: ${failure.message}`,
            });
            return { failure };
          }
          await emit(trx, env, companyId, seqs.first, 'MODEL_FALLBACK', {
            from: first.route,
            to: decision.route,
            reason: e.message,
          });
          return { next: { ...decision, ...target } };
        });
        if ('retry' in next) throw e; // transient: Temporal retries the step from its route
        if ('failure' in next) throw next.failure;
        try {
          out = await attempt(next.next);
        } catch (e2) {
          if (!activity.cancellationSignal.aborted)
            await failed(seqs.second, { route: next.next.route, error: reasonOf(e2) });
          throw permanent(e2);
        }
        index = next.next.index;
        served = next.next.route;
      }
      const { res, costMicros } = out;
      await withRunTx(db, env, async (trx) => {
        await emit(trx, env, companyId, seqs.completed, 'MODEL_COMPLETED', {
          route: served,
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          costMicros,
          ...(res.usageReported === false ? { usageReported: false } : {}),
          durationMs: res.durationMs,
          toolCalls: res.toolCalls.map((c) => c.name.slice(0, 64)),
          contentPreview: preview(res.content),
        });
        const usage: RunUsage = {
          ...input.usage,
          steps: input.usage.steps + 1,
          promptTokens: input.usage.promptTokens + res.promptTokens,
          completionTokens: input.usage.completionTokens + res.completionTokens,
          costMicros: input.usage.costMicros + costMicros,
        };
        await trx
          .updateTable('agent_runs')
          .set({ usage: JSON.stringify(usage) })
          .where('id', '=', env.runId)
          .where('state', '=', 'running')
          .execute();
      });
      return { ...res, routeIndex: index, costMicros };
    },

    /**
     * Server-side authorization immediately before execution (RUN-006, SEC-011). A refused call
     * returns an explanation to the model; it never executes.
     */
    async runTool(input: {
      token: string;
      seq: number;
      call: ToolCall;
      effectiveTools: string[];
    }): Promise<{ content: string; allowed: boolean }> {
      const env = envelope(input.token, envelopeKey);
      const name = input.call.name.slice(0, 64);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        await emit(trx, env, run.company_id, input.seq, 'TOOL_REQUESTED', {
          tool: name,
          argumentsPreview: preview(JSON.stringify(input.call.arguments)),
        });
        // Re-check against the run's stored grants, not the workflow's copy. A call whose
        // arguments the provider garbled is refused visibly; it never runs on substitutes.
        const decision = input.call.invalid
          ? { allowed: false as const, reason: input.call.invalid }
          : authorizeToolCall(name, run.effective_tools, TOOL_SPECS);
        if (!decision.allowed) {
          await emit(trx, env, run.company_id, input.seq + 1, 'TOOL_REJECTED', {
            tool: name,
            reason: decision.reason,
          });
          return { allowed: false, content: `Refused: ${decision.reason}. Continue without it.` };
        }
        await emit(trx, env, run.company_id, input.seq + 1, 'TOOL_ALLOWED', { tool: name });
        try {
          let data: unknown;
          let extra: Record<string, unknown> = {};
          if (WORKSPACE_TOOLS.includes(name)) {
            const task = await trx
              .selectFrom('tasks')
              .select('repository_id')
              .where('id', '=', run.task_id)
              .executeTakeFirstOrThrow();
            const target = await codingTarget(trx, task.repository_id, run);
            if (!target) throw new ToolInputError('this task has no repository');
            ({ data, event: extra } = await workspaceTool(
              trx,
              env,
              run.company_id,
              target,
              name,
              input.call.arguments,
            ));
          } else if (PULL_REQUEST_TOOLS.includes(name)) {
            // High risk: records an approval request only; nothing outside the run changes.
            ({ data, event: extra } = await requestPullRequestMerge(
              trx,
              env,
              run,
              input.call.arguments,
            ));
          } else if (DESIGN_TOOLS.includes(name)) {
            ({ data, event: extra } = await submitDesignConcept(
              trx,
              env,
              run,
              input.call.arguments,
            ));
          } else {
            data = await executeTool(trx, run.company_id, run.task_id, name, input.call.arguments);
          }
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_SUCCEEDED', {
            tool: name,
            ...extra,
            resultPreview: preview(JSON.stringify(data)),
          });
          return { allowed: true, content: untrusted(name, data) };
        } catch (e) {
          if (e instanceof ApplicationFailure) throw e;
          const message = e instanceof ToolInputError ? e.message : 'tool failed';
          await emit(trx, env, run.company_id, input.seq + 2, 'TOOL_FAILED', {
            tool: name,
            error: message,
          });
          return { allowed: true, content: `Tool error: ${message}` };
        }
      });
    },

    /** Records the outcome exactly once and moves the task (never to accepted, WORK-005). */
    async finishRun(input: {
      token: string;
      seq: number;
      outcome: Outcome;
      usage: RunUsage;
      output?: string;
      reason?: string;
    }): Promise<void> {
      const env = envelope(input.token, envelopeKey);
      await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        if (run.state !== 'queued' && run.state !== 'running') return; // already finished (retry)
        const state =
          input.outcome === 'completed_unverified'
            ? 'succeeded'
            : input.outcome === 'cancelled'
              ? 'cancelled'
              : 'failed';
        const nextTask =
          input.outcome === 'completed_unverified'
            ? 'in_review'
            : input.outcome === 'cancelled'
              ? 'ready'
              : 'failed';
        await trx
          .updateTable('agent_runs')
          .set({
            state,
            outcome: input.outcome,
            usage: JSON.stringify(input.usage),
            output: input.output ? input.output.slice(0, 20_000) : null,
            failure_reason: input.reason ? input.reason.slice(0, 2000) : null,
            ended_at: new Date(),
          })
          .where('id', '=', run.id)
          .execute();
        const eventType: RunEventType =
          input.outcome === 'completed_unverified'
            ? 'RUN_COMPLETED'
            : input.outcome === 'cancelled'
              ? 'RUN_CANCELLED'
              : input.outcome === 'budget_exhausted'
                ? 'BUDGET_EXHAUSTED'
                : 'RUN_FAILED';
        await emit(trx, env, run.company_id, input.seq, eventType, {
          outcome: input.outcome,
          ...(input.reason ? { reason: input.reason.slice(0, 500) } : {}),
          ...(input.output ? { outputPreview: preview(input.output) } : {}),
          usage: input.usage,
        });
        const task = await trx
          .selectFrom('tasks')
          .select(['state'])
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        if (task.state === 'running') {
          await trx
            .updateTable('tasks')
            .set({ state: nextTask })
            .where('id', '=', run.task_id)
            .execute();
          await trx
            .insertInto('task_transitions')
            .values({
              tenant_id: env.tenantId,
              company_id: run.company_id,
              task_id: run.task_id,
              from_state: 'running',
              to_state: nextTask,
              actor_type: 'agent',
              actor_id: run.agent_id,
              reason: `run ${input.outcome.replace('_', ' ')}`,
              run_id: run.id,
              correlation_id: randomUUID(),
            })
            .execute();
        }
        const correlation = randomUUID();
        await trx
          .insertInto('audit_events')
          .values({
            tenant_id: env.tenantId,
            actor_type: 'agent',
            actor_id: run.agent_id,
            action: 'agent_run.finished',
            resource_type: 'agent_run',
            resource_id: run.id,
            correlation_id: correlation,
            event_metadata: JSON.stringify({
              outcome: input.outcome,
              usage: input.usage,
              taskId: run.task_id,
            }),
          })
          .execute();
        await trx
          .insertInto('outbox_events')
          .values({
            tenant_id: env.tenantId,
            event_type: 'AgentRunFinished',
            aggregate_type: 'agent_run',
            aggregate_id: run.id,
            aggregate_version: 1,
            payload: JSON.stringify({
              runId: run.id,
              taskId: run.task_id,
              outcome: input.outcome,
              correlationId: correlation,
            }),
          })
          .execute();
      });
      deps.log.info({ runId: env.runId, outcome: input.outcome }, 'run finished');
    },

    /** Coding runs: downloads the repository at its default-branch head into the run workspace. */
    async prepareWorkspace(input: { token: string; seq: number }): Promise<{ baseSha: string }> {
      const env = envelope(input.token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const task = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const target = await codingTarget(trx, task.repository_id, run);
        if (!target)
          throw ApplicationFailure.nonRetryable(
            'this task has no repository',
            'RepositoryNotReady',
          );
        const r = await prepareWorkspace(trx, env, target, input.seq, (seq, type, payload) =>
          emit(trx, env, run.company_id, seq, type, payload),
        );
        return { baseSha: r.baseSha };
      });
    },

    /** Coding runs: verifies in the sandbox, commits on a run branch and opens the pull request. */
    async publishChanges(input: {
      token: string;
      seq: number;
      taskTitle: string;
    }): Promise<{ url: string; number: number; testsPassed: boolean | null } | null> {
      const env = envelope(input.token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const task = await trx
          .selectFrom('tasks')
          .select('repository_id')
          .where('id', '=', run.task_id)
          .executeTakeFirstOrThrow();
        const target = await codingTarget(trx, task.repository_id, run);
        if (!target) return null;
        const r = await publishChanges(
          trx,
          env,
          run,
          target,
          input.taskTitle,
          input.seq,
          (seq, type, payload) => emit(trx, env, run.company_id, seq, type, payload),
        );
        return r ? { url: r.url, number: r.number, testsPassed: r.testsPassed } : null;
      });
    },
  };
}

export type Activities = ReturnType<typeof createActivities>;

function optionalEnum<T extends string>(
  v: unknown,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v))
    throw new ToolInputError(`${name} must be one of ${allowed.join(', ')}`);
  return v as T;
}

async function executeTool(
  trx: Transaction<DB>,
  companyId: string,
  taskId: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  switch (name) {
    case 'catalog_search': {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      if (q.length < 2 || q.length > 100)
        throw new ToolInputError('query must be 2-100 characters');
      const r = await searchCatalog(trx, companyId, q, 20);
      return { coverage: 'registered_only', truncated: r.truncated, matches: r.items };
    }
    case 'knowledge_search': {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      if (q.length < 2 || q.length > 200)
        throw new ToolInputError('query must be 2-200 characters');
      const kind = optionalEnum(args.kind, KNOWLEDGE_KINDS, 'kind');
      const scopeType = optionalEnum(args.scopeType, KNOWLEDGE_SCOPE_TYPES, 'scopeType');
      // The run-bound role already hides other companies and restricted items; say so here too.
      const r = await searchKnowledge(trx, companyId, {
        q,
        kind,
        scopeType,
        statuses: ['current', 'stale'],
        includeRestricted: false,
        limit: 10,
      });
      const now = new Date();
      return {
        coverage: 'recorded_knowledge_only',
        truncated: r.truncated,
        items: r.items.map((h) => ({
          id: h.id,
          kind: h.kind,
          title: h.title,
          body: h.body.length > 2000 ? `${h.body.slice(0, 2000)}…` : h.body,
          scope: { type: h.scope_type, id: h.scope_id },
          classification: h.classification,
          ...knowledgeProvenance(h, now),
        })),
      };
    }
    case 'task_details': {
      const t = await trx
        .selectFrom('tasks')
        .select(['title', 'description', 'acceptance_criteria', 'state'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow();
      // Pull requests earlier runs opened for this task, as last observed (not live).
      const prs = await trx
        .selectFrom('pull_requests')
        .select(['number', 'url', 'state', 'head_sha', 'checks_status', 'observed_at'])
        .where('task_id', '=', taskId)
        .orderBy('created_at')
        .execute();
      return {
        title: t.title,
        description: t.description,
        acceptanceCriteria: t.acceptance_criteria,
        state: t.state,
        pullRequests: prs.map((p) => ({
          number: p.number,
          url: p.url,
          state: p.state,
          headSha: p.head_sha,
          checks: p.checks_status,
          observedAt: p.observed_at.toISOString(),
        })),
      };
    }
    default:
      throw new ToolInputError(`tool ${name} is not implemented`);
  }
}
