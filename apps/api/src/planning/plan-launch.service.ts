import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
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
  type TasksTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { firstOpenDependency, openDependencies } from '../common/dependencies.js';
import { RuntimeService } from '../runtime/runtime.service.js';
import { BaselineCheckService } from '../engineering/test-profile-baseline.service.js';
import type { Ctx } from './planning.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Outcome = In<typeof PlanLaunchOutcome>;
type Item = In<typeof PlanDraftLaunch>['items'][number];
/** The readiness of one item, read before the launch transaction (RUN-013 preview). */
export type Readiness =
  { ok: true; preview: In<typeof RunPreview> } | { ok: false; code: string; message: string };
/**
 * ADR-0133: for an item pinned to a tested baseline, the provider head read before the launch
 * transaction (null: unreadable), or why the check could not be resolved (another tenant's).
 */
export type ObservedHead =
  { ok: true; headSha: string | null } | { ok: false; code: string; message: string };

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
    @Inject(BaselineCheckService) private readonly baselines: BaselineCheckService,
  ) {}

  /**
   * ADR-0133: the provider head of each pinned item's check, read before the launch transaction
   * (no network call holds a task lock), as a direct start reads it. A check the caller cannot
   * see refuses only its item.
   */
  async observeHeads(scope: TenantScope, items: Item[]): Promise<Map<string, ObservedHead>> {
    const out = new Map<string, ObservedHead>();
    for (const i of items) {
      if (!i.baselineCheckId) continue;
      try {
        out.set(i.taskId, {
          ok: true,
          headSha: await this.baselines.observedHead(scope, i.baselineCheckId),
        });
      } catch (e) {
        if (!(e instanceof DomainError)) throw e;
        out.set(i.taskId, { ok: false, code: e.code, message: e.detail });
      }
    }
    return out;
  }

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
        .leftJoin('agent_runs as r', 'r.id', 'l.run_id')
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
          'i.test_repair as intent_test_repair',
          'r.test_repair as run_test_repair',
          'r.baseline_sha',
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
                testRepair: (l.intent_test_repair ?? l.run_test_repair) === true,
                baselineSha: l.baseline_sha ?? null,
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
    /** ADR-0133: provider heads observed before this transaction, by task, for pinned items. */
    heads: Map<string, ObservedHead> = new Map(),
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
      // ADR-0133: a pin whose check could not be resolved before the transaction changes nothing.
      const head = item.baselineCheckId ? heads.get(item.taskId) : undefined;
      if (item.baselineCheckId && (!head || !head.ok)) {
        results.push(
          refuse(
            item.taskId,
            head && !head.ok ? head.code : 'baseline_start_unavailable',
            head && !head.ok ? head.message : 'The tested revision was not checked.',
          ),
        );
        continue;
      }
      await sql`SAVEPOINT plan_launch`.execute(trx);
      try {
        const res = await this.launchOne(
          trx,
          ctx,
          d,
          item,
          task,
          started,
          head?.ok ? head.headSha : null,
        );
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
          testRepair: input.items.find((i) => i.taskId === x.taskId)?.testRepair === true,
          baselineCheckId: input.items.find((i) => i.taskId === x.taskId)?.baselineCheckId ?? null,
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

  /**
   * One item, under the caller's savepoint, through the same transaction-taking runtime steps a
   * person's own actions use (ADR-0065 §3): attach the repository (RuntimeService
   * .attachTaskContextTx: before the first run, of the task's project, under the task lock),
   * then either mark the task ready (markReadyTx) and start its run (createRun), or authorize
   * one run in advance (putRunIntentTx), never replacing an authorization the task already has.
   * Each step records its usual audit and outbox events.
   */
  private async launchOne(
    trx: Trx,
    ctx: Ctx,
    d: { id: string; company_id: string },
    item: Item,
    locked: Selectable<TasksTable>,
    started: In<typeof AgentRun>[],
    /** ADR-0133: the provider head read before the transaction, for a pinned item. */
    observedHeadSha: string | null,
  ): Promise<Outcome> {
    let task = locked;
    if (item.repositoryId && item.repositoryId !== task.repository_id)
      task = await this.runtime.attachTaskContextTx(
        trx,
        ctx,
        task,
        { repositoryId: item.repositoryId },
        { draftId: d.id },
      );
    const waits = await firstOpenDependency(trx, task.id);
    // ADR-0133: a tested revision pins an immediate start only. A deferred start happens later,
    // when the pinned head is likely stale, so an item that now waits is refused alone (the
    // savepoint undoes the repository attach); the person decides whether to authorize it.
    if (waits && item.baselineCheckId)
      throw new DomainError(
        'baseline_start_unavailable',
        `"${task.title}" now waits for "${waits.title}", so it cannot start now from the tested revision; nothing was authorized for it. Launch it without the tested revision to authorize a start once that work is accepted.`,
        { reason: 'dependency_open', blockingTaskId: waits.id },
      );
    const record = (
      outcome: 'started' | 'authorized',
      runId: string | null,
      intentId: string | null,
    ) =>
      trx
        .insertInto('plan_draft_launches')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          draft_id: d.id,
          task_id: task.id,
          task_version: item.expectedVersion,
          agent_id: item.agentId,
          repository_id: item.repositoryId ?? null,
          outcome,
          run_id: runId,
          intent_id: intentId,
          created_by: ctx.scope.userId,
        })
        .execute();
    if (!waits) {
      if (task.state === 'proposed')
        task = await this.runtime.markReadyTx(
          trx,
          ctx,
          task,
          `ready: execution authorized from plan draft ${d.id}`,
          { meta: { draftId: d.id } },
        );
      // ADR-0128: the item's one-repair choice, pinned on the run like a start from the task page.
      // ADR-0133: and the item's tested revision, re-checked by the same start validation.
      const run = await this.runtime.createRun(trx, ctx, task.id, item.agentId, undefined, {
        testRepair: item.testRepair === true,
        ...(item.baselineCheckId
          ? { baseline: { checkId: item.baselineCheckId, observedHeadSha } }
          : {}),
      });
      await record('started', run.id, null);
      started.push(run);
      return { taskId: task.id, outcome: 'started', runId: run.id, intentId: null, reasons: [] };
    }
    // It waits for other work: authorize one run in advance (ADR-0056), bound to this version.
    const expiresAt = item.expiresAt
      ? new Date(item.expiresAt)
      : new Date(Date.now() + RUN_INTENT_MAX_DAYS * 86_400_000 - 60_000);
    const intent = await this.runtime.putRunIntentTx(
      trx,
      ctx,
      task,
      { agentId: item.agentId, expiresAt, testRepair: item.testRepair === true },
      { replace: false, meta: { draftId: d.id } },
    );
    await record('authorized', null, intent.id);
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
