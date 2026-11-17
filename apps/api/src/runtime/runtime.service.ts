import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Logger } from 'pino';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
  type Client,
} from '@temporalio/client';
import type {
  Agent,
  AgentCreate,
  AgentRun,
  ExecutionPolicy,
  ExecutionPolicyUpdate,
  RunEvent,
  Task,
  TaskCreate,
  TaskDetail,
  TaskTransition,
} from '@aicos/contracts';
import { canTransition, DomainError, type TaskState } from '@aicos/domain';
import {
  DESIGN_TOOLS,
  effectiveTools,
  IMPLEMENTED_TOOLS,
  signEnvelope,
  WORKSPACE_TOOLS,
} from '@aicos/agent-runtime';
import {
  isForeignKeyViolation,
  isUniqueViolation,
  withTenantTx,
  type AgentRunsTable,
  type AgentsTable,
  type DB as Schema,
  type TasksTable,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, LOGGER, TEMPORAL } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import type { CursorCodec } from '../common/cursor.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);
const digest = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

/** Conservative defaults until an owner saves a policy: read-only tools, local model only. */
export const DEFAULT_POLICY = {
  allowedTools: ['catalog_search', 'task_details'] as ('catalog_search' | 'task_details')[],
  allowedModelRoutes: ['ollama:qwen3:4b'],
  maxSteps: 8,
  maxToolCalls: 10,
  maxTotalTokens: 60_000,
  maxDurationSeconds: 600,
};

const toAgent = (r: Selectable<AgentsTable>): In<typeof Agent> => ({
  id: r.id,
  companyId: r.company_id,
  slug: r.slug,
  name: r.name,
  roleTitle: r.role_title,
  instructions: r.instructions,
  instructionsDigest: r.instructions_digest,
  allowedTools: r.allowed_tools,
  modelRoute: r.model_route,
  status: r.status,
  version: r.version,
  createdAt: iso(r.created_at),
});

const toTask = (r: Selectable<TasksTable>): In<typeof Task> => ({
  id: r.id,
  projectId: r.project_id,
  companyId: r.company_id,
  title: r.title,
  description: r.description,
  acceptanceCriteria: r.acceptance_criteria,
  state: r.state,
  assigneeAgentId: r.assignee_agent_id,
  repositoryId: r.repository_id,
  designBriefId: r.design_brief_id,
  version: r.version,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
});

type RunRow = Selectable<AgentRunsTable> & { agent_name: string; task_title: string };
const toRun = (r: RunRow): In<typeof AgentRun> => ({
  id: r.id,
  taskId: r.task_id,
  taskTitle: r.task_title,
  projectId: r.project_id,
  agentId: r.agent_id,
  agentName: r.agent_name,
  agentVersion: r.agent_version,
  instructionsDigest: r.instructions_digest,
  modelProvider: r.model_provider,
  modelId: r.model_id,
  adapterId: r.adapter_id,
  state: r.state,
  outcome: r.outcome,
  effectiveTools: r.effective_tools,
  limits: r.limits,
  usage: r.usage,
  output: r.output,
  failureReason: r.failure_reason,
  initiatedBy: r.initiated_by,
  cancelRequestedAt: isoOrNull(r.cancel_requested_at),
  createdAt: iso(r.created_at),
  startedAt: isoOrNull(r.started_at),
  endedAt: isoOrNull(r.ended_at),
});

@Injectable()
export class RuntimeService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(TEMPORAL) private readonly temporal: Client,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly log: Logger,
  ) {}

  private async company(trx: Trx, companyId: string) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
  }

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    payload: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload },
    });
  }

  // ------------------------------------------------------------------ agents
  async createAgent(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof AgentCreate>) {
    await this.company(trx, companyId);
    let row: Selectable<AgentsTable>;
    try {
      row = await trx
        .insertInto('agents')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          department_id: null,
          slug: input.slug,
          name: input.name,
          role_title: input.roleTitle,
          instructions: input.instructions,
          instructions_digest: digest(input.instructions),
          allowed_tools: [...new Set(input.allowedTools)],
          model_route: input.modelRoute,
          created_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'An agent with this slug already exists in the company.');
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'agent.created',
      'agent',
      row.id,
      { slug: row.slug, allowedTools: row.allowed_tools, modelRoute: row.model_route },
      'AgentCreated',
      { agentId: row.id, companyId },
    );
    return toAgent(row);
  }

  async listAgents(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      // ponytail: agents per company are few; unpaginated with a hard cap of 500.
      const rows = await trx
        .selectFrom('agents')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('name')
        .limit(500)
        .execute();
      return { items: rows.map(toAgent) };
    });
  }

  async getAgent(scope: TenantScope, id: string) {
    const r = await withTenantTx(this.db, scope, (trx) =>
      trx.selectFrom('agents').selectAll().where('id', '=', id).executeTakeFirst(),
    );
    if (!r) throw notFound();
    return toAgent(r);
  }

  // ------------------------------------------------------------------ policy
  private async policyFor(trx: Trx, companyId: string): Promise<In<typeof ExecutionPolicy>> {
    const p = await trx
      .selectFrom('execution_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) return { companyId, isDefault: true, version: 0, ...DEFAULT_POLICY };
    return {
      companyId,
      isDefault: false,
      version: p.version,
      allowedTools: p.allowed_tools,
      allowedModelRoutes: p.allowed_model_routes,
      maxSteps: p.max_steps,
      maxToolCalls: p.max_tool_calls,
      maxTotalTokens: p.max_total_tokens,
      maxDurationSeconds: p.max_duration_seconds,
    } as In<typeof ExecutionPolicy>;
  }

  async getPolicy(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      return this.policyFor(trx, companyId);
    });
  }

  /** Optimistic update; version 0 means "create from defaults" (If-Match "0"). */
  async putPolicy(
    ctx: Ctx,
    companyId: string,
    expected: number,
    input: In<typeof ExecutionPolicyUpdate>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      const current = await this.policyFor(trx, companyId);
      if (current.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The policy changed since you loaded it. Reload and retry.',
          { etag: `"${current.version}"` },
        );
      const values = {
        allowed_tools: [...new Set(input.allowedTools)],
        allowed_model_routes: [...new Set(input.allowedModelRoutes)],
        max_steps: input.maxSteps,
        max_tool_calls: input.maxToolCalls,
        max_total_tokens: input.maxTotalTokens,
        max_duration_seconds: input.maxDurationSeconds,
        updated_by: ctx.scope.userId,
        updated_at: new Date(),
      };
      if (current.isDefault) {
        await trx
          .insertInto('execution_policies')
          .values({ tenant_id: ctx.scope.tenantId, company_id: companyId, ...values })
          .execute();
      } else {
        const r = await trx
          .updateTable('execution_policies')
          .set(values)
          .where('company_id', '=', companyId)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1)
          throw new DomainError(
            'precondition_failed',
            'The policy changed since you loaded it. Reload and retry.',
          );
      }
      const saved = await this.policyFor(trx, companyId);
      await this.audit(
        trx,
        ctx,
        'execution_policy.updated',
        'company',
        companyId,
        { ...input, version: saved.version },
        'ExecutionPolicyUpdated',
        { companyId, version: saved.version },
      );
      return saved;
    });
  }

  // ------------------------------------------------------------------ tasks
  async createTask(trx: Trx, ctx: Ctx, projectId: string, input: In<typeof TaskCreate>) {
    const project = await trx
      .selectFrom('projects')
      .select(['id', 'company_id'])
      .where('id', '=', projectId)
      .executeTakeFirst();
    if (!project) throw notFound();
    if (input.repositoryId) {
      // CAP-006/010: a team may only point its agents at repositories of applications it owns.
      const repo = await trx
        .selectFrom('repositories as r')
        .innerJoin('applications as a', 'a.id', 'r.application_id')
        .select('a.owning_project_id')
        .where('r.id', '=', input.repositoryId)
        .executeTakeFirst();
      if (!repo) throw notFound();
      if (repo.owning_project_id !== projectId)
        throw new DomainError(
          'forbidden',
          'This repository belongs to another team’s application. Raise a capability request instead.',
        );
    }
    const row = await trx
      .insertInto('tasks')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: project.company_id,
        project_id: projectId,
        title: input.title,
        description: input.description,
        acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
        assignee_agent_id: null,
        repository_id: input.repositoryId,
        design_brief_id: input.designBriefId,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
      .catch((e: unknown) => {
        if (isForeignKeyViolation(e))
          throw new DomainError(
            'not_found',
            'The repository or design brief was not found in this company.',
          );
        throw e;
      });
    await this.audit(
      trx,
      ctx,
      'task.created',
      'task',
      row.id,
      { projectId, title: row.title },
      'TaskCreated',
      { taskId: row.id, projectId },
    );
    return toTask(row);
  }

  async listTasks(
    scope: TenantScope,
    projectId: string,
    cursors: CursorCodec,
    limit: number,
    cursor?: string,
  ) {
    const listScope = `tasks:${scope.tenantId}:${projectId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', projectId)
          .executeTakeFirst())
      )
        throw notFound();
      let q = trx
        .selectFrom('tasks')
        .selectAll()
        .select(sql<string>`created_at::text`.as('cursor_ts'))
        .where('project_id', '=', projectId);
      if (after)
        q = q.where(sql<boolean>`(created_at, id) > (${after.ts}::timestamptz, ${after.id}::uuid)`);
      return q
        .orderBy('created_at')
        .orderBy('id')
        .limit(limit + 1)
        .execute();
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map(toTask),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  private runs(trx: Trx) {
    return trx
      .selectFrom('agent_runs as r')
      .innerJoin('agents as a', 'a.id', 'r.agent_id')
      .innerJoin('tasks as t', 't.id', 'r.task_id')
      .selectAll('r')
      .select(['a.name as agent_name', 't.title as task_title']);
  }

  async getTask(scope: TenantScope, id: string): Promise<In<typeof TaskDetail>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const t = await trx.selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirst();
      if (!t) throw notFound();
      const transitions = await trx
        .selectFrom('task_transitions')
        .selectAll()
        .where('task_id', '=', id)
        .orderBy('created_at')
        .execute();
      const runs = await this.runs(trx)
        .where('r.task_id', '=', id)
        .orderBy('r.created_at', 'desc')
        .execute();
      return {
        task: toTask(t),
        transitions: transitions.map((x): In<typeof TaskTransition> => ({
          id: x.id,
          fromState: x.from_state,
          toState: x.to_state,
          actorType: x.actor_type,
          actorId: x.actor_id,
          reason: x.reason,
          runId: x.run_id,
          createdAt: iso(x.created_at),
        })),
        runs: (runs as RunRow[]).map(toRun),
      };
    });
  }

  /** Human transitions only (accept, rework, retry, cancel...). Agents can never accept (WORK-005). */
  async transitionTask(ctx: Ctx, id: string, expected: number, to: TaskState, reason: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const t = await trx.selectFrom('tasks').selectAll().where('id', '=', id).executeTakeFirst();
      if (!t) throw notFound();
      if (t.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'The task changed since you loaded it. Reload and retry.',
          { etag: `"${t.version}"` },
        );
      if (!canTransition(t.state, to, 'human'))
        throw new DomainError('conflict', `A person cannot move a task from ${t.state} to ${to}.`);
      const row = await trx
        .updateTable('tasks')
        .set({ state: to })
        .where('id', '=', id)
        .where('version', '=', expected)
        .returningAll()
        .executeTakeFirst();
      if (!row)
        throw new DomainError(
          'precondition_failed',
          'The task changed since you loaded it. Reload and retry.',
        );
      await trx
        .insertInto('task_transitions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: t.company_id,
          task_id: id,
          from_state: t.state,
          to_state: to,
          actor_type: 'human',
          actor_id: ctx.scope.userId,
          reason,
          run_id: null,
          correlation_id: ctx.correlationId,
        })
        .execute();
      await this.audit(
        trx,
        ctx,
        `task.${to}`,
        'task',
        id,
        { from: t.state, to, reason },
        'TaskTransitioned',
        { taskId: id, from: t.state, to },
      );
      return toTask(row);
    });
  }

  // ------------------------------------------------------------------ runs
  /**
   * Starts a bounded run (SAD §10.5 steps 1-4): validates task, agent and policy, records the
   * immutable run configuration and RUN_QUEUED, then dispatches the durable workflow with a
   * signed envelope. Tools = agent grants ∩ company policy ∩ implemented tools.
   */
  async createRun(trx: Trx, ctx: Ctx, taskId: string, agentId: string) {
    const task = await trx
      .selectFrom('tasks')
      .selectAll()
      .where('id', '=', taskId)
      .executeTakeFirst();
    if (!task) throw notFound();
    const agent = await trx
      .selectFrom('agents')
      .selectAll()
      .where('id', '=', agentId)
      .executeTakeFirst();
    if (!agent || agent.company_id !== task.company_id)
      throw new DomainError('not_found', 'The agent was not found in this company.');
    if (agent.status !== 'active')
      throw new DomainError('conflict', `Agent ${agent.name} is ${agent.status}.`);
    if (!canTransition(task.state, 'running', 'system'))
      throw new DomainError(
        'conflict',
        `Only a ready task can be run (this one is ${task.state}).`,
      );
    const policy = await this.policyFor(trx, task.company_id);
    if (!policy.allowedModelRoutes.includes(agent.model_route)) {
      throw new DomainError(
        'conflict',
        `Model route ${agent.model_route} is not allowed by the company execution policy.`,
      );
    }
    // Context-dependent tools exist only when the task has the context they act on.
    const available = IMPLEMENTED_TOOLS.filter(
      (t) =>
        (task.repository_id || !WORKSPACE_TOOLS.includes(t)) &&
        (task.design_brief_id || !DESIGN_TOOLS.includes(t)),
    );
    const tools = effectiveTools(agent.allowed_tools, policy.allowedTools, available);
    const runId = randomUUID();
    const [provider, ...rest] = agent.model_route.split(':');
    let run: Selectable<AgentRunsTable>;
    try {
      run = await trx
        .insertInto('agent_runs')
        .values({
          id: runId,
          tenant_id: ctx.scope.tenantId,
          company_id: task.company_id,
          project_id: task.project_id,
          task_id: taskId,
          agent_id: agentId,
          agent_version: agent.version,
          instructions_digest: agent.instructions_digest,
          model_provider: provider ?? 'unknown',
          model_id: rest.join(':'),
          // The worker records the adapter that actually serves the run (RUN-011).
          adapter_id: 'pending',
          workflow_id: `agent-run-${runId}`,
          limits: JSON.stringify({
            maxSteps: policy.maxSteps,
            maxToolCalls: policy.maxToolCalls,
            maxTotalTokens: policy.maxTotalTokens,
            maxDurationSeconds: policy.maxDurationSeconds,
          }),
          effective_tools: tools,
          initiated_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError('conflict', 'This task already has a run in progress.');
      if (isForeignKeyViolation(e)) throw notFound();
      throw e;
    }
    await trx
      .insertInto('run_events')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        run_id: runId,
        seq: 0,
        type: 'RUN_QUEUED',
        payload: JSON.stringify({ initiatedBy: ctx.scope.userId, tools, limits: run.limits }),
      })
      .execute();
    await trx
      .updateTable('tasks')
      .set({ state: 'running', assignee_agent_id: agentId })
      .where('id', '=', taskId)
      .execute();
    await trx
      .insertInto('task_transitions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: task.company_id,
        task_id: taskId,
        from_state: 'ready',
        to_state: 'running',
        actor_type: 'human',
        actor_id: ctx.scope.userId,
        reason: `started run with ${agent.name}`,
        run_id: runId,
        correlation_id: ctx.correlationId,
      })
      .execute();
    await this.audit(
      trx,
      ctx,
      'agent_run.queued',
      'agent_run',
      runId,
      { taskId, agentId, tools, modelRoute: agent.model_route },
      'AgentRunQueued',
      { runId, taskId, agentId },
    );
    return toRun({ ...run, agent_name: agent.name, task_title: task.title });
  }

  /** After commit: hand the run to the durable workflow. A dispatch failure is recorded, not hidden. */
  async dispatch(scope: TenantScope, run: In<typeof AgentRun>) {
    const token = signEnvelope(
      {
        runId: run.id,
        tenantId: scope.tenantId,
        exp: Math.floor(Date.now() / 1000) + run.limits.maxDurationSeconds + 3600,
      },
      this.env.WORKER_ENVELOPE_KEY,
    );
    try {
      await this.temporal.workflow.start('agentRun', {
        taskQueue: this.env.TEMPORAL_TASK_QUEUE,
        workflowId: `agent-run-${run.id}`,
        args: [token],
        workflowExecutionTimeout: `${run.limits.maxDurationSeconds + 600} seconds`,
      });
    } catch (e) {
      if (e instanceof WorkflowExecutionAlreadyStartedError) return; // idempotent replay
      this.log.error({ err: e, runId: run.id }, 'workflow dispatch failed');
      await withTenantTx(this.db, scope, async (trx) => {
        await trx
          .updateTable('agent_runs')
          .set({
            state: 'failed',
            outcome: 'dispatch_failed',
            failure_reason: 'The run could not be handed to the execution service.',
            ended_at: new Date(),
          })
          .where('id', '=', run.id)
          .where('state', '=', 'queued')
          .execute();
        await trx
          .updateTable('tasks')
          .set({ state: 'ready' })
          .where('id', '=', run.taskId)
          .where('state', '=', 'running')
          .execute();
      });
      throw new DomainError(
        'not_ready',
        'The execution service is unavailable. The run was not started and the task is ready again.',
      );
    }
  }

  async getRun(scope: TenantScope, id: string) {
    const r = await withTenantTx(this.db, scope, (trx) =>
      this.runs(trx).where('r.id', '=', id).executeTakeFirst(),
    );
    if (!r) throw notFound();
    return toRun(r as RunRow);
  }

  async runEvents(
    scope: TenantScope,
    id: string,
    after: number,
  ): Promise<{ items: In<typeof RunEvent>[] }> {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx.selectFrom('agent_runs').select('id').where('id', '=', id).executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('run_events')
        .select(['seq', 'type', 'payload', 'created_at'])
        .where('run_id', '=', id)
        .where('seq', '>', after)
        .orderBy('seq')
        .limit(500)
        .execute();
      return {
        items: rows.map((e) => ({
          seq: e.seq,
          type: e.type,
          payload: e.payload,
          createdAt: iso(e.created_at),
        })),
      };
    });
  }

  /** Requests cancellation; the workflow records RUN_CANCELLED and returns the task to ready. */
  async cancelRun(ctx: Ctx, id: string) {
    const run = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('agent_runs')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.state !== 'queued' && r.state !== 'running')
        throw new DomainError('conflict', `The run already ended (${r.state}).`);
      await trx
        .updateTable('agent_runs')
        .set({ cancel_requested_at: new Date() })
        .where('id', '=', id)
        .execute();
      await this.audit(
        trx,
        ctx,
        'agent_run.cancel_requested',
        'agent_run',
        id,
        {},
        'AgentRunCancelRequested',
        { runId: id },
      );
      return r;
    });
    try {
      await this.temporal.workflow.getHandle(run.workflow_id).cancel();
    } catch (e) {
      if (!(e instanceof WorkflowNotFoundError)) throw e;
    }
    return this.getRun(ctx.scope, id);
  }
}
