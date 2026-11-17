import { randomUUID } from 'node:crypto';
import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import type { Kysely, Transaction } from 'kysely';
import type { Logger } from 'pino';
import {
  authorizeToolCall,
  ModelError,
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
import { KNOWLEDGE_KINDS, KNOWLEDGE_SCOPE_TYPES } from '@aicos/domain';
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
  modelRoute: string;
  nextSeq: number;
  /** True when the task changes a repository: the workflow prepares a working copy and publishes a PR. */
  coding: boolean;
  taskTitle: string;
}

export interface Deps {
  db: Kysely<DB>;
  envelopeKey: string;
  /** Resolves a model route (`provider:model`) recorded on the run to an adapter. */
  modelFor(route: string): ModelAdapter;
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

export function createActivities(deps: Deps) {
  const { db, envelopeKey } = deps;

  return {
    /** Verifies the envelope, marks the run running, and assembles the bounded context. */
    async startRun(token: string): Promise<RunContext> {
      const env = envelope(token, envelopeKey);
      return withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        const base = {
          limits: run.limits,
          effectiveTools: run.effective_tools,
          modelRoute: `${run.model_provider}:${run.model_id}`,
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
        if (coding) await codingTarget(trx, task.repository_id); // fails the run early if not verified
        let adapterId: string;
        try {
          adapterId = deps.modelFor(base.modelRoute).id;
        } catch (e) {
          throw ApplicationFailure.nonRetryable(
            `model route ${base.modelRoute} is unavailable: ${(e as Error).message}`,
            'ModelRouteUnavailable',
          );
        }
        if (run.state === 'queued') {
          await trx
            .updateTable('agent_runs')
            .set({ state: 'running', started_at: new Date(), adapter_id: adapterId })
            .where('id', '=', run.id)
            .execute();
        }
        await emit(trx, env, run.company_id, 1, 'RUN_STARTED', {
          agentVersion: run.agent_version,
          modelRoute: base.modelRoute,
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

    /** One model call, recorded as MODEL_REQUESTED/COMPLETED with token usage (RUN-005). */
    async modelStep(input: {
      token: string;
      seq: number;
      route: string;
      messages: ChatMessage[];
      tools: ToolSpec[];
      usage: RunUsage;
    }): Promise<ModelResponse> {
      const env = envelope(input.token, envelopeKey);
      const adapter = deps.modelFor(input.route);
      const companyId = await withRunTx(db, env, async (trx) => {
        const run = await runRow(trx, env);
        await emit(trx, env, run.company_id, input.seq, 'MODEL_REQUESTED', {
          provider: adapter.provider,
          model: adapter.model,
          adapter: adapter.id,
          messages: input.messages.length,
        });
        return run.company_id;
      });
      let res: ModelResponse;
      // Heartbeats let Temporal detect a dead worker quickly and deliver cancellation, which
      // aborts the in-flight model request.
      const activity = Context.current();
      const beat = setInterval(() => activity.heartbeat(), 5000);
      try {
        res = await adapter.chat({
          messages: input.messages,
          tools: input.tools,
          timeoutMs: 150_000,
          signal: activity.cancellationSignal,
        });
      } catch (e) {
        if (activity.cancellationSignal.aborted) throw e;
        if (e instanceof ModelError && !e.transient)
          throw ApplicationFailure.nonRetryable(e.message, 'PermanentModelError');
        throw e;
      } finally {
        clearInterval(beat);
      }
      await withRunTx(db, env, async (trx) => {
        await emit(trx, env, companyId, input.seq + 1, 'MODEL_COMPLETED', {
          promptTokens: res.promptTokens,
          completionTokens: res.completionTokens,
          durationMs: res.durationMs,
          toolCalls: res.toolCalls.map((c) => c.name.slice(0, 64)),
          contentPreview: preview(res.content),
        });
        const usage = {
          ...input.usage,
          steps: input.usage.steps + 1,
          promptTokens: input.usage.promptTokens + res.promptTokens,
          completionTokens: input.usage.completionTokens + res.completionTokens,
        };
        await trx
          .updateTable('agent_runs')
          .set({ usage: JSON.stringify(usage) })
          .where('id', '=', env.runId)
          .where('state', '=', 'running')
          .execute();
      });
      return res;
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
        // Re-check against the run's stored grants, not the workflow's copy.
        const decision = authorizeToolCall(name, run.effective_tools, TOOL_SPECS);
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
            const target = await codingTarget(trx, task.repository_id);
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
        const target = await codingTarget(trx, task.repository_id);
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
        const target = await codingTarget(trx, task.repository_id);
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
