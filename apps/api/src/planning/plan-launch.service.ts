import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  RUN_INTENT_MAX_DAYS,
  type AgentRun,
  type PlanDraftLaunch,
  type PlanDraftLaunchResult,
  type PlanDraftLaunchView,
  type PlanLaunchOutcome,
  type RunPreview,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { firstOpenDependency, openDependencies } from '../common/dependencies.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import type { Ctx } from './planning.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Outcome = In<typeof PlanLaunchOutcome>;
type Item = In<typeof PlanDraftLaunch>['items'][number];
/** The readiness of one item, read before the launch transaction (RUN-013 preview). */
export type Readiness =
  { ok: true; preview: In<typeof RunPreview> } | { ok: false; code: string; message: string };

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
/** A task this launch moves to ready itself, or one already ready. */
const LAUNCHABLE = ['proposed', 'ready'];

/**
 * Authorize execution of an applied plan in one pass (ADR-0062). For each created task the
 * person names an employee (and a repository when the work needs one): a task that waits for
 * nothing is moved to ready and its run is started (RuntimeService.createRun, the same start the
 * task page makes); a task that waits for others gets a one-shot run intent (ADR-0056) that
 * starts it when they clear. Every item is bound to the task version the person reviewed. The
 * launch is one transaction (per-item savepoints, so one refusal leaves the others), recorded in
 * plan_draft_launches; a task already launched from the draft is reported, never launched again.
 */
@Injectable()
export class PlanLaunchService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(RuntimeService) private readonly runtime: RuntimeService,
  ) {}

  private async appliedDraft(trx: Trx, id: string, lock = false) {
    let q = trx.selectFrom('plan_drafts').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const d = await q.executeTakeFirst();
    if (!d) throw notFound();
    return d;
  }

  private created(trx: Trx, draftId: string) {
    return trx
      .selectFrom('plan_draft_tasks as p')
      .innerJoin('tasks as t', 't.id', 'p.created_task_id')
      .select([
        'p.key',
        'p.position',
        't.id',
        't.title',
        't.state',
        't.version',
        't.repository_id',
        't.company_id',
        't.project_id',
      ])
      .where('p.draft_id', '=', draftId)
      .orderBy('p.position')
      .execute();
  }

  /** The created tasks of an applied draft with what each waits for and how it was launched. */
  async view(scope: TenantScope, draftId: string): Promise<In<typeof PlanDraftLaunchView>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.appliedDraft(trx, draftId);
      const tasks = await this.created(trx, draftId);
      const launches = await trx
        .selectFrom('plan_draft_launches as l')
        .leftJoin('task_run_intents as i', 'i.id', 'l.intent_id')
        .select([
          'l.task_id',
          'l.outcome',
          'l.agent_id',
          'l.task_version',
          'l.run_id',
          'l.intent_id',
          'l.created_by',
          'l.created_at',
          'i.state as intent_state',
        ])
        .where('l.draft_id', '=', draftId)
        .execute();
      const byTask = new Map(launches.map((l) => [l.task_id, l]));
      const out: In<typeof PlanDraftLaunchView>['tasks'] = [];
      for (const t of tasks) {
        const waits = await openDependencies(trx, t.id).orderBy('dd.created_at').execute();
        const l = byTask.get(t.id);
        out.push({
          key: t.key,
          taskId: t.id,
          title: t.title,
          state: t.state,
          version: t.version,
          repositoryId: t.repository_id,
          waitsFor: waits.map((w) => ({ taskId: w.id, title: w.title })),
          launch: l
            ? {
                outcome: l.outcome,
                agentId: l.agent_id,
                taskVersion: l.task_version,
                runId: l.run_id,
                intentId: l.intent_id,
                intentState: l.intent_state ?? null,
                createdBy: l.created_by,
                createdAt: iso(l.created_at),
              }
            : null,
        });
      }
      return { draftId, tasks: out };
    });
  }

  /**
   * Readiness of each item before the launch transaction, with the run preview a start would
   * make. Read-only; the launch re-checks under lock (createRun runs the same assessment).
   */
  async readiness(
    scope: TenantScope,
    draftId: string,
    items: Item[],
  ): Promise<Map<string, Readiness>> {
    await withTenantTx(this.db, scope, (trx) => this.appliedDraft(trx, draftId));
    const out = new Map<string, Readiness>();
    for (const i of items) {
      try {
        out.set(i.taskId, {
          ok: true,
          preview: await this.runtime.previewRun(scope, i.taskId, i.agentId),
        });
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        out.set(i.taskId, { ok: false, code: e.code, message: e.detail });
      }
    }
    return out;
  }

  async launch(
    trx: Trx,
    ctx: Ctx,
    draftId: string,
    input: In<typeof PlanDraftLaunch>,
    ready: Map<string, Readiness>,
    /** Runs started here, for the caller to dispatch after commit. */
    started: In<typeof AgentRun>[],
  ): Promise<In<typeof PlanDraftLaunchResult>> {
    // Locking the draft serializes launches of it: a duplicate waits, then finds the records.
    const d = await this.appliedDraft(trx, draftId, true);
    if (d.status !== 'applied')
      throw new DomainError(
        'conflict',
        `Only an applied plan can be launched; this one is ${d.status}. Applying creates the tasks; it starts nothing.`,
      );
    const tasks = new Map((await this.created(trx, draftId)).map((t) => [t.id, t]));
    for (const i of input.items)
      if (!tasks.has(i.taskId))
        throw new DomainError(
          'validation_failed',
          'Only tasks created by this plan can be launched.',
          {
            errors: [{ path: 'items', message: `task ${i.taskId} was not created by this plan` }],
          },
        );
    const done = new Map(
      (
        await trx
          .selectFrom('plan_draft_launches')
          .selectAll()
          .where('draft_id', '=', draftId)
          .execute()
      ).map((l) => [l.task_id, l]),
    );
    // Lock the tasks to launch (id order), then hold every item to the version that was reviewed.
    const todo = input.items.filter((i) => !done.has(i.taskId));
    const locked = new Map(
      todo.length
        ? (
            await trx
              .selectFrom('tasks')
              .selectAll()
              .where(
                'id',
                'in',
                todo.map((i) => i.taskId),
              )
              .orderBy('id')
              .forUpdate()
              .execute()
          ).map((t) => [t.id, t])
        : [],
    );
    for (const i of todo) {
      const t = locked.get(i.taskId);
      if (!t) throw notFound();
      if (t.version !== i.expectedVersion)
        throw new DomainError(
          'precondition_failed',
          `"${t.title}" changed since you reviewed it (version ${i.expectedVersion}, now ${t.version}). Reload and review it again; nothing was launched.`,
          { taskId: t.id, etag: `"${t.version}"` },
        );
    }

    const order = [...input.items].sort(
      (a, b) => (tasks.get(a.taskId)?.position ?? 0) - (tasks.get(b.taskId)?.position ?? 0),
    );
    const results: Outcome[] = [];
    const refuse = (taskId: string, code: string, message: string): Outcome => ({
      taskId,
      outcome: 'refused',
      runId: null,
      intentId: null,
      reasons: [{ code, message }],
    });
    for (const item of order) {
      const prior = done.get(item.taskId);
      if (prior) {
        results.push({
          taskId: item.taskId,
          outcome: 'already_launched',
          runId: prior.run_id,
          intentId: prior.intent_id,
          reasons: [],
        });
        continue;
      }
      const task = locked.get(item.taskId);
      if (!task) throw notFound(); // every item not yet launched was locked above
      if (!LAUNCHABLE.includes(task.state)) {
        results.push(
          refuse(
            item.taskId,
            'task_not_ready',
            `The task is ${task.state.replace('_', ' ')}; only a proposed or ready task can be launched.`,
          ),
        );
        continue;
      }
      const r = ready.get(item.taskId);
      if (!r || !r.ok) {
        results.push(refuse(item.taskId, r?.code ?? 'not_found', r?.message ?? 'Not checked.'));
        continue;
      }
      // This launch makes a proposed task ready, and a task that waits gets an intent instead.
      const blocking = r.preview.reasons.filter(
        (x) => x.blocking && x.code !== 'task_not_ready' && x.code !== 'dependency_open',
      );
      if (blocking.length) {
        results.push({
          taskId: item.taskId,
          outcome: 'refused',
          runId: null,
          intentId: null,
          reasons: blocking.map((x) => ({ code: x.code, message: x.message })),
        });
        continue;
      }
      await sql`SAVEPOINT plan_launch`.execute(trx);
      try {
        const res = await this.launchOne(trx, ctx, d, item, task, started);
        await sql`RELEASE SAVEPOINT plan_launch`.execute(trx);
        results.push(res);
      } catch (e) {
        await sql`ROLLBACK TO SAVEPOINT plan_launch`.execute(trx);
        if (e instanceof DomainError) results.push(refuse(item.taskId, e.code, e.detail));
        else if (isUniqueViolation(e))
          results.push(
            refuse(
              item.taskId,
              'conflict',
              'This task already has a run in progress or an active run authorization.',
            ),
          );
        else throw e;
      }
    }
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'plan_draft.launched',
      resourceType: 'plan_draft',
      resourceId: draftId,
      metadata: {
        items: results.map((x) => ({
          taskId: x.taskId,
          outcome: x.outcome,
          runId: x.runId,
          intentId: x.intentId,
          codes: x.reasons.map((y) => y.code),
        })),
      },
      event: {
        type: 'PlanDraftLaunched',
        version: 1,
        payload: {
          draftId,
          started: results.filter((x) => x.outcome === 'started').map((x) => x.taskId),
          authorized: results.filter((x) => x.outcome === 'authorized').map((x) => x.taskId),
        },
      },
    });
    // Answer in the order asked.
    const byTask = new Map(results.map((x) => [x.taskId, x]));
    return {
      draftId,
      items: input.items.flatMap((i) => {
        const r = byTask.get(i.taskId);
        return r ? [r] : [];
      }),
    };
  }

  private async launchOne(
    trx: Trx,
    ctx: Ctx,
    d: { id: string; company_id: string },
    item: Item,
    task: {
      id: string;
      state: string;
      version: number;
      repository_id: string | null;
      project_id: string;
      title: string;
    },
    started: In<typeof AgentRun>[],
  ): Promise<Outcome> {
    const audit = (
      action: string,
      metadata: Record<string, unknown>,
      event: string,
      payload: Record<string, unknown>,
    ) =>
      recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action,
        resourceType: 'task',
        resourceId: task.id,
        metadata,
        event: { type: event, version: 1, payload },
      });
    let version = task.version;
    if (item.repositoryId && item.repositoryId !== task.repository_id) {
      // Same rules as attaching on the task page: a repository of the task's project, before
      // the first run.
      const repo = await trx
        .selectFrom('repositories as r')
        .innerJoin('applications as a', 'a.id', 'r.application_id')
        .select('r.id')
        .where('r.id', '=', item.repositoryId)
        .where('a.owning_project_id', '=', task.project_id)
        .executeTakeFirst();
      if (!repo)
        throw new DomainError('not_found', 'The repository was not found in this task’s project.');
      if (
        await trx
          .selectFrom('agent_runs')
          .select('id')
          .where('task_id', '=', task.id)
          .limit(1)
          .executeTakeFirst()
      )
        throw new DomainError('conflict', 'This task has already run, so its repository is fixed.');
      const row = await trx
        .updateTable('tasks')
        .set({ repository_id: item.repositoryId })
        .where('id', '=', task.id)
        .returning(['version'])
        .executeTakeFirstOrThrow();
      await audit(
        'task.updated',
        {
          changed: ['repositoryId'],
          repositoryId: item.repositoryId,
          fromVersion: version,
          toVersion: row.version,
          draftId: d.id,
        },
        'TaskUpdated',
        { taskId: task.id, version: row.version },
      );
      version = row.version;
    }
    const waits = await firstOpenDependency(trx, task.id);
    if (!waits) {
      if (task.state === 'proposed') {
        await trx
          .updateTable('tasks')
          .set({ state: 'ready' })
          .where('id', '=', task.id)
          .where('version', '=', version)
          .executeTakeFirstOrThrow();
        await trx
          .insertInto('task_transitions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: d.company_id,
            task_id: task.id,
            from_state: 'proposed',
            to_state: 'ready',
            actor_type: 'human',
            actor_id: ctx.scope.userId,
            reason: `ready: execution authorized from plan draft ${d.id}`,
            run_id: null,
            correlation_id: ctx.correlationId,
          })
          .execute();
      }
      const run = await this.runtime.createRun(trx, ctx, task.id, item.agentId);
      await trx
        .insertInto('plan_draft_launches')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          draft_id: d.id,
          task_id: task.id,
          task_version: item.expectedVersion,
          agent_id: item.agentId,
          repository_id: item.repositoryId ?? null,
          outcome: 'started',
          run_id: run.id,
          intent_id: null,
          created_by: ctx.scope.userId,
        })
        .execute();
      started.push(run);
      return { taskId: task.id, outcome: 'started', runId: run.id, intentId: null, reasons: [] };
    }
    // It waits for other work: authorize one run in advance (ADR-0056), bound to this version.
    const now = Date.now();
    const max = now + RUN_INTENT_MAX_DAYS * 86_400_000;
    const expiresAt = item.expiresAt ? new Date(item.expiresAt) : new Date(max);
    if (expiresAt.getTime() <= now + 60_000 || expiresAt.getTime() > max)
      throw new DomainError(
        'validation_failed',
        `The authorization must expire between one minute and ${RUN_INTENT_MAX_DAYS} days from now.`,
      );
    const agent = await trx
      .selectFrom('agents')
      .select(['id', 'name'])
      .where('id', '=', item.agentId)
      .where('company_id', '=', d.company_id)
      .executeTakeFirst();
    if (!agent) throw new DomainError('not_found', 'The agent was not found in this company.');
    const intent = await trx
      .insertInto('task_run_intents')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: d.company_id,
        task_id: task.id,
        agent_id: agent.id,
        task_version: version,
        expires_at: expiresAt,
        created_by: ctx.scope.userId,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    await audit(
      'task.run_intent.authorized',
      {
        intentId: intent.id,
        agentId: agent.id,
        taskVersion: version,
        expiresAt: iso(expiresAt),
        draftId: d.id,
      },
      'TaskRunIntentAuthorized',
      { taskId: task.id, intentId: intent.id, agentId: agent.id },
    );
    await trx
      .insertInto('plan_draft_launches')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: d.company_id,
        draft_id: d.id,
        task_id: task.id,
        task_version: item.expectedVersion,
        agent_id: agent.id,
        repository_id: item.repositoryId ?? null,
        outcome: 'authorized',
        run_id: null,
        intent_id: intent.id,
        created_by: ctx.scope.userId,
      })
      .execute();
    return {
      taskId: task.id,
      outcome: 'authorized',
      runId: null,
      intentId: intent.id,
      reasons: [
        {
          code: 'dependency_open',
          message: `Starts when "${waits.title}" and any other work it waits for is accepted.`,
        },
      ],
    };
  }
}
