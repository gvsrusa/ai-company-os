import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Logger } from 'pino';
import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError,
  type Client,
} from '@temporalio/client';
import {
  planCycle,
  type PlanDraft,
  type PlanDraftCreate,
  type PlanDraftObjectiveConfirm,
  type PlanDraftPreview,
  type PlanDraftSummary,
  type PlanDraftSuccessorRemap,
  type PlanDraftUpdate,
  type PlanReviewAnswer,
  type PlanReviewHandoff,
} from '@aicos/contracts';
import { DomainError, taskQueueFor, type Role } from '@aicos/domain';
import { signEnvelope } from '@aicos/agent-runtime';
import {
  isCheckViolation,
  withTenantTx,
  type DB as Schema,
  type PlanDraftTasksTable,
  type PlanDraftsTable,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, LOGGER, TEMPORAL } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import { cycle } from '../common/members.js';
import { startFailure } from '../runtime/runtime.service.js';
import { currentReviewRoute, receivesPlan } from '../operations/plan-ready.js';
import { answerReview, handOffReview, reviewView } from './plan-review.js';
import { emptyTrail, planEligibility } from './plan-eligibility.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}
/** Who dispatches: the person after their create, or the service principal recovering it. */
export interface DispatchCtx extends Ctx {
  actorType: 'human' | 'service';
}
export type PlanDispatchResult = { state: 'started' | 'refused' | 'pending' | 'settled' };
type DraftRow = Selectable<PlanDraftsTable>;
type Dispatch = { state: 'pending' | 'started' | 'refused' | 'cancelled'; attempts: number } | null;
/** The model calls a planning run had authorized, from the spend ledger (ADR-0091). */
type Charges = { calls: number; settledMicros: number; unresolvedMicros: number };
const NO_CHARGES: Charges = { calls: 0, settledMicros: 0, unresolvedMicros: 0 };
type TaskRow = Selectable<PlanDraftTasksTable>;

/**
 * When a generating draft counts as stranded: past the workflow's own execution timeout (the run
 * budget + 600 s) with a margin, so a live run always finishes or times out first (ADR-0062).
 */
export const dispatchDeadline = (maxDurationSeconds: number, now = Date.now()) =>
  new Date(now + (Number(maxDurationSeconds) + 900) * 1000);
/** The deterministic planning workflow id of a draft (ADR-0059). */
export const planWorkflowId = (planningRunId: string) => `plan-draft-${planningRunId}`;

const NEVER_STARTED =
  'The planning run was never started by the execution service, so nothing was generated and no model was called. Draft again.';
const REFUSED =
  'The planning run could not be handed to the execution service. Nothing was generated; draft a new plan when it is available.';
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
const isoOrNull = (d: Date | null) => (d ? d.toISOString() : null);

function cancellation(d: DraftRow, charges: Charges) {
  if (d.status !== 'cancelled' || !d.cancelled_at || !d.cancelled_by) return null;
  return {
    cancelledAt: iso(d.cancelled_at),
    cancelledBy: d.cancelled_by,
    afterCall: d.cancelled_after_call === true,
    ...charges,
  };
}

function base(
  d: DraftRow,
  dispatch: Dispatch,
  charges: Charges = NO_CHARGES,
  replacedBy: string | null = null,
  /** ADR-0143: the pinned pool's current name. */
  poolName: string | null = null,
) {
  return {
    id: d.id,
    companyId: d.company_id,
    objectiveId: d.objective_id,
    objectiveVersion: d.objective_version,
    projectId: d.project_id,
    projectName: d.project_name,
    agentId: d.agent_id,
    agentVersion: d.agent_version,
    plannerName: d.planner_name,
    workerPool: d.worker_pool_id ? { id: d.worker_pool_id, name: poolName ?? '' } : null,
    status: d.status,
    planningRunId: d.planning_run_id,
    modelRoutes: d.model_routes,
    modelRoute: d.model_route,
    limits: {
      maxTotalTokens: Number(d.limits.maxTotalTokens),
      maxCostMicros: Number(d.limits.maxCostMicros),
      maxDurationSeconds: Number(d.limits.maxDurationSeconds),
    },
    usage: {
      promptTokens: Number(d.usage.promptTokens ?? 0),
      completionTokens: Number(d.usage.completionTokens ?? 0),
      costMicros: Number(d.usage.costMicros ?? 0),
    },
    usageMeasured: d.usage_measured,
    failureReason: d.failure_reason,
    dispatchDeadline: isoOrNull(d.dispatch_deadline),
    dispatch,
    cancellation: cancellation(d, charges),
    createdBy: d.created_by,
    version: d.version,
    createdAt: iso(d.created_at),
    updatedAt: iso(d.updated_at),
    generatedAt: isoOrNull(d.generated_at),
    appliedAt: isoOrNull(d.applied_at),
    appliedBy: d.applied_by,
    retryOf: d.retry_of,
    replacedBy,
  };
}
const toTask = (t: TaskRow) => ({
  key: t.key,
  position: t.position,
  title: t.title,
  description: t.description,
  acceptanceCriteria: t.acceptance_criteria,
  dependsOn: t.depends_on,
  selected: t.selected,
  createdTaskId: t.created_task_id,
  requirementIds: t.requirement_ids,
});

/**
 * Task plan drafts (ADR-0059): a planner agent proposes tasks for a project linked to an
 * objective; people edit and select them; apply creates the selected ones as proposed tasks
 * with their dependencies in one transaction.
 */
@Injectable()
export class PlanningService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(LOGGER) private readonly log: Logger,
    @Inject(TEMPORAL) private readonly temporal: Client,
  ) {}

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

  private async draft(trx: Trx, id: string, lock = false): Promise<DraftRow> {
    let q = trx.selectFrom('plan_drafts').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const d = await q.executeTakeFirst();
    if (!d) throw notFound();
    return d;
  }

  private async tasks(trx: Trx, draftId: string) {
    return trx
      .selectFrom('plan_draft_tasks')
      .selectAll()
      .where('draft_id', '=', draftId)
      .orderBy('position')
      .execute();
  }

  private async dispatchOf(trx: Trx, id: string): Promise<Dispatch> {
    const r = await trx
      .selectFrom('plan_dispatches')
      .select(['state', 'attempts'])
      .where('draft_id', '=', id)
      .executeTakeFirst();
    return r ? { state: r.state, attempts: r.attempts } : null;
  }

  /** Calls authorized for cancelled drafts' planning runs, and their charge (ADR-0091). */
  private async charges(trx: Trx, draftIds: string[]): Promise<Map<string, Charges>> {
    const out = new Map<string, Charges>();
    if (draftIds.length === 0) return out;
    const rows = await trx
      .selectFrom('model_spend_reservations')
      .select([
        'plan_draft_id',
        sql<number>`count(*)::int`.as('calls'),
        sql<string>`coalesce(sum(settled_micros) FILTER (WHERE state = 'settled'), 0)::text`.as(
          'settled',
        ),
        sql<string>`coalesce(sum(reserved_micros) FILTER (WHERE state IN ('held','ambiguous')), 0)::text`.as(
          'unresolved',
        ),
      ])
      .where('plan_draft_id', 'in', draftIds)
      .groupBy('plan_draft_id')
      .execute();
    for (const r of rows)
      if (r.plan_draft_id)
        out.set(r.plan_draft_id, {
          calls: Number(r.calls),
          settledMicros: Number(r.settled),
          unresolvedMicros: Number(r.unresolved),
        });
    return out;
  }

  /** ADR-0103: the draft that generates this one again, if any. */
  private async successor(trx: Trx, id: string): Promise<string | null> {
    const r = await trx
      .selectFrom('plan_drafts')
      .select('id')
      .where('retry_of', '=', id)
      .executeTakeFirst();
    return r?.id ?? null;
  }

  /** ADR-0103: the requirements selected for a draft, with their current lifecycle. */
  private async requirements(trx: Trx, draftId: string) {
    const rows = await trx
      .selectFrom('plan_draft_requirements as s')
      .innerJoin('requirements as r', (j) =>
        j.onRef('r.tenant_id', '=', 's.tenant_id').onRef('r.id', '=', 's.requirement_id'),
      )
      // ADR-0111: the successor, named so a stale selection points at what replaced it.
      .leftJoin('requirements as n', (j) =>
        j.onRef('n.tenant_id', '=', 'r.tenant_id').onRef('n.replaces_id', '=', 'r.id'),
      )
      .select([
        's.requirement_id',
        's.key',
        's.statement',
        's.requirement_version',
        'r.status',
        'r.version',
        'n.id as successor_id',
        'n.key as successor_key',
        'n.status as successor_status',
        'n.statement as successor_statement',
        'n.version as successor_version',
      ])
      .where('s.draft_id', '=', draftId)
      .orderBy('s.position')
      .execute();
    return rows.map((r) => ({
      id: r.requirement_id,
      key: r.key,
      statement: r.statement,
      version: r.requirement_version,
      currentStatus: r.status,
      currentVersion: r.version,
      replacedBy:
        r.successor_id &&
        r.successor_key &&
        r.successor_status &&
        r.successor_statement !== null &&
        r.successor_version !== null
          ? {
              id: r.successor_id,
              key: r.successor_key,
              status: r.successor_status,
              statement: r.successor_statement,
              version: r.successor_version,
            }
          : null,
    }));
  }

  /** ADR-0114: the remaps to agreed successors recorded on a draft, oldest first. */
  private async amendments(trx: Trx, draftId: string) {
    const rows = await trx
      .selectFrom('plan_draft_requirement_amendments as a')
      .innerJoin('plan_draft_requirements as s', (j) =>
        j
          .onRef('s.tenant_id', '=', 'a.tenant_id')
          .onRef('s.draft_id', '=', 'a.draft_id')
          .onRef('s.requirement_id', '=', 'a.predecessor_id'),
      )
      .innerJoin('requirements as r', (j) =>
        j.onRef('r.tenant_id', '=', 'a.tenant_id').onRef('r.id', '=', 'a.successor_id'),
      )
      .select([
        'a.id',
        'a.predecessor_id',
        's.key as predecessor_key',
        'a.successor_id',
        'a.successor_key',
        'a.successor_version',
        'a.successor_statement',
        'r.status as successor_status',
        'a.task_keys',
        'a.draft_version',
        'a.created_by',
        'a.created_at',
      ])
      .where('a.draft_id', '=', draftId)
      .orderBy('a.created_at')
      .orderBy('a.id')
      .execute();
    return rows.map((a) => ({
      id: a.id,
      predecessorId: a.predecessor_id,
      predecessorKey: a.predecessor_key,
      successorId: a.successor_id,
      successorKey: a.successor_key,
      successorVersion: a.successor_version,
      successorStatement: a.successor_statement,
      successorCurrentStatus: a.successor_status,
      taskKeys: a.task_keys,
      draftVersion: a.draft_version,
      createdBy: a.created_by,
      createdAt: iso(a.created_at),
    }));
  }

  /** ADR-0143: names of the pools drafts are pinned to (members read their tenant's pools). */
  private async poolNames(trx: Trx, ids: readonly (string | null)[]) {
    const wanted = [...new Set(ids.filter((x): x is string => typeof x === 'string'))];
    if (wanted.length === 0) return new Map<string, string>();
    const rows = await trx
      .selectFrom('worker_pools')
      .select(['id', 'name'])
      .where('id', 'in', wanted)
      .execute();
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  /** ADR-0148: objective changes people confirmed on a draft, oldest first. */
  private async confirmations(trx: Trx, draftId: string) {
    return trx
      .selectFrom('plan_draft_objective_confirmations')
      .selectAll()
      .where('draft_id', '=', draftId)
      .orderBy('to_objective_version')
      .execute();
  }

  /** ADR-0148: what the planner saw, and the objective revision the plan serves now. */
  private async objectiveReview(trx: Trx, d: DraftRow) {
    const rows = await this.confirmations(trx, d.id);
    return {
      plannedObjective: { title: d.objective_title, description: d.objective_description },
      servesObjectiveVersion: rows.at(-1)?.to_objective_version ?? d.objective_version,
      objectiveConfirmations: rows.map((c) => ({
        id: c.id,
        draftVersion: c.draft_version,
        fromObjectiveVersion: c.from_objective_version,
        toObjectiveVersion: c.to_objective_version,
        objectiveTitle: c.objective_title,
        objectiveDescription: c.objective_description,
        confirmedBy: c.confirmed_by,
        confirmedAt: iso(c.created_at),
      })),
    };
  }

  private async full(trx: Trx, id: string): Promise<In<typeof PlanDraft>> {
    const d = await this.draft(trx, id);
    const charges = d.status === 'cancelled' ? (await this.charges(trx, [id])).get(id) : undefined;
    const requirements = await this.requirements(trx, id);
    return {
      ...base(
        d,
        await this.dispatchOf(trx, id),
        charges,
        d.status === 'failed' ? await this.successor(trx, id) : null,
        (await this.poolNames(trx, [d.worker_pool_id])).get(d.worker_pool_id ?? '') ?? null,
      ),
      ...(await this.objectiveReview(trx, d)),
      tasks: (await this.tasks(trx, id)).map(toTask),
      requirements,
      // An amendment names a requirement of the snapshot, so a draft without one has none.
      amendments: requirements.length ? await this.amendments(trx, id) : [],
    };
  }

  /**
   * ADR-0103: the selected requirements, checked as agreed requirements of the project, in the
   * order given. An id that is not a requirement of this project (another project's REQ-n, another
   * tenant's id, or none) is 404 without saying which; one that is not agreed is refused.
   */
  private async selectedRequirements(trx: Trx, projectId: string, ids: readonly string[]) {
    if (ids.length === 0) return [];
    const rows = await trx
      .selectFrom('requirements')
      .select(['id', 'project_id', 'key', 'statement', 'status', 'version'])
      .where('id', 'in', [...ids])
      .forShare()
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => {
      const r = byId.get(id);
      if (!r || r.project_id !== projectId)
        throw new DomainError(
          'not_found',
          'A selected requirement was not found among the requirements of this project.',
          { errors: [{ path: 'requirementIds', message: `unknown requirement ${id}` }] },
        );
      if (r.status !== 'agreed')
        throw new DomainError(
          'plan_requirement_unavailable',
          `${r.key} is ${r.status}; only agreed requirements can be planned against.`,
          { requirementId: r.id, key: r.key, status: r.status },
        );
      return r;
    });
  }

  // ------------------------------------------------------------------ preview (ADR-0148)
  /**
   * Whether the selected planner can draft a plan for the selected project now: the create's own
   * checks (planEligibility), read without locks, in a read-only transaction. Nothing is created,
   * held, queued or sent. A refusal is the verdict, with its remedy; an unknown or foreign
   * objective, project or planner is the same 404 the create answers.
   */
  async preview(
    scope: TenantScope,
    objectiveId: string,
    input: { projectId: string; agentId: string },
  ): Promise<In<typeof PlanDraftPreview>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx);
      const trail = emptyTrail();
      const o = await trx
        .selectFrom('objectives')
        .select('version')
        .where('id', '=', objectiveId)
        .executeTakeFirst();
      if (!o) throw notFound();
      let blocking: In<typeof PlanDraftPreview>['blocking'] = null;
      try {
        await planEligibility(trx, this.env.POOLS_ENABLED, objectiveId, input, {
          lock: false,
          trail,
        });
      } catch (e) {
        if (!(e instanceof DomainError) || e.code === 'not_found') throw e;
        const remedy = typeof e.extra.remedy === 'string' ? e.extra.remedy : null;
        blocking = { code: e.code, message: e.detail, remedy };
      }
      return {
        objectiveId,
        objectiveVersion: o.version,
        projectId: input.projectId,
        agentId: input.agentId,
        agentVersion: trail.agentVersion,
        execution: trail.execution,
        workerPool: trail.workerPool,
        routes: trail.routes,
        eligible: blocking === null,
        blocking,
      };
    });
  }

  // ------------------------------------------------------------------ create
  /**
   * Records the draft with its snapshot (objective version, project, planner, routes and budget
   * of the execution policy). The planning run is handed to the worker after commit (dispatch).
   * The planner never gets tools. ADR-0143: a planner on a private worker pool plans there; its
   * pool is pinned on the draft and needs a worker online that can make the planning call.
   */
  async createDraft(
    trx: Trx,
    ctx: Ctx,
    objectiveId: string,
    input: In<typeof PlanDraftCreate>,
    /** ADR-0103: the failed draft this one generates again. */
    retryOf: string | null = null,
  ): Promise<In<typeof PlanDraft>> {
    // ADR-0148: the same checks the preview shows, with the objective and project locked.
    const {
      objective: o,
      project,
      agent,
      pool,
      policy,
      allowed,
    } = await planEligibility(trx, this.env.POOLS_ENABLED, objectiveId, input, { lock: true });
    const selected = await this.selectedRequirements(trx, project.id, input.requirementIds ?? []);
    const row = await trx
      .insertInto('plan_drafts')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: o.company_id,
        objective_id: objectiveId,
        objective_version: o.version,
        objective_title: o.title,
        objective_description: o.description,
        project_id: project.id,
        project_name: project.name,
        agent_id: agent.id,
        agent_version: agent.version,
        planner_name: agent.name,
        planner_instructions: agent.instructions,
        model_routes: allowed,
        limits: JSON.stringify({
          maxTotalTokens: policy.maxTotalTokens,
          maxCostMicros: policy.maxCostMicros,
          maxDurationSeconds: policy.maxDurationSeconds,
        }),
        planning_run_id: randomUUID(),
        // ADR-0081: only spend-ledger workers may execute the planning run.
        execution_route: 'ledger',
        created_by: ctx.scope.userId,
        updated_by: ctx.scope.userId,
        retry_of: retryOf,
        // Set only for a pool planner (a platform draft leaves the column at its default).
        ...(pool ? { worker_pool_id: pool.id } : {}),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    // ADR-0103: the selected requirements as they are now; the planner gets them as data.
    if (selected.length)
      await trx
        .insertInto('plan_draft_requirements')
        .values(
          selected.map((r, position) => ({
            tenant_id: ctx.scope.tenantId,
            company_id: row.company_id,
            draft_id: row.id,
            requirement_id: r.id,
            position,
            requirement_version: r.version,
            key: r.key,
            statement: r.statement,
          })),
        )
        .execute();
    // ADR-0086: the dispatch intent commits with the draft, so a crash before the hand-off is
    // recovered on the draft's own planning run id and route instead of stranding a `draft`.
    await trx
      .insertInto('plan_dispatches')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: row.company_id,
        draft_id: row.id,
        planning_run_id: row.planning_run_id,
        workflow_id: planWorkflowId(row.planning_run_id),
        execution_route: row.execution_route,
        created_by: ctx.scope.userId,
      })
      .execute();
    await this.audit(
      trx,
      ctx,
      'plan_draft.created',
      'plan_draft',
      row.id,
      {
        objectiveId,
        objectiveVersion: o.version,
        projectId: project.id,
        agentId: agent.id,
        modelRoutes: allowed,
        planningRunId: row.planning_run_id,
        requirementIds: selected.map((r) => r.id),
        retryOf,
        workerPoolId: pool?.id ?? null,
      },
      'PlanDraftCreated',
      { draftId: row.id, objectiveId, projectId: project.id },
    );
    return {
      ...base(row, { state: 'pending', attempts: 0 }, NO_CHARGES, null, pool?.name ?? null),
      plannedObjective: { title: row.objective_title, description: row.objective_description },
      servesObjectiveVersion: row.objective_version,
      objectiveConfirmations: [],
      tasks: [],
      requirements: selected.map((r) => ({
        id: r.id,
        key: r.key,
        statement: r.statement,
        version: r.version,
        currentStatus: r.status,
        currentVersion: r.version,
        replacedBy: null,
      })),
      amendments: [],
    };
  }

  // ------------------------------------------------------------------ dispatch (ADR-0086)
  /**
   * Hands a draft to its planning workflow and settles its dispatch record, exactly once. Run by
   * the API after the create commits (`now`; also on a replayed create) and by the reconciler for
   * stragglers (`recover`, as the tenant's service principal, under its lease):
   *
   * 1. Under the record's row lock: a settled record ends here. A draft still `draft` is moved
   *    to generating (its dispatch deadline set) — or, past the retry window, failed (it never
   *    started). A draft that already produced a result settles the record as started.
   * 2. A draft that was already generating may have been started by an earlier attempt whose
   *    answer was lost: the same workflow id is described first. Found (running or ended) →
   *    started; the outcome reconciler owns an ended one. Confirmed missing → started again
   *    within the window, or failed after it. No answer → the record stays pending.
   * 3. The start uses the draft's persisted route, its own planning run id and the snapshot
   *    taken at creation (routes, limits, creator), with duplicate workflow ids rejected, so a
   *    finished run is never repeated: "already started" is success. Only a definitive refusal
   *    fails the draft; an ambiguous or unreachable Temporal leaves the record pending (the
   *    founder sees "confirming dispatch") and the reconciler retries with backoff.
   */
  async dispatch(
    ctx: DispatchCtx,
    draftId: string,
    mode: 'now' | 'recover',
  ): Promise<PlanDispatchResult> {
    const prep = await withTenantTx(this.db, ctx.scope, async (trx) => {
      const rec = await trx
        .selectFrom('plan_dispatches')
        .select(['state', 'attempts', sql<boolean>`expires_at < now()`.as('expired')])
        .where('draft_id', '=', draftId)
        .forUpdate()
        .executeTakeFirst();
      if (rec?.state !== 'pending') return { done: 'settled' as const };
      const d = await this.draft(trx, draftId, true);
      if (d.status === 'ready' || d.status === 'applied') {
        await this.settleRow(trx, ctx, d, mode, { state: 'started' });
        return { done: 'started' as const };
      }
      if (d.status === 'cancelled') return { done: 'settled' as const };
      if (d.status === 'failed') {
        // A result was recorded (by the worker or the outcome reconciler): the run was handed over.
        await this.settleRow(trx, ctx, d, mode, { state: 'started' });
        return { done: 'started' as const };
      }
      if (d.status === 'draft') {
        if (rec.expired) {
          await this.settleRow(trx, ctx, d, mode, { state: 'refused', reason: NEVER_STARTED });
          return { done: 'refused' as const };
        }
        await trx
          .updateTable('plan_drafts')
          .set({
            status: 'generating',
            // After it, a draft still generating is stranded and reconciled (ADR-0062).
            dispatch_deadline: dispatchDeadline(d.limits.maxDurationSeconds),
            updated_by: ctx.scope.userId,
          })
          .where('id', '=', draftId)
          .execute();
        return { draft: d, attempts: rec.attempts, expired: false, fresh: true };
      }
      return { draft: d, attempts: rec.attempts, expired: rec.expired, fresh: false };
    });
    if ('done' in prep) return { state: prep.done };
    const d = prep.draft;
    const handle = this.temporal.workflow.getHandle(planWorkflowId(d.planning_run_id));
    if (!prep.fresh) {
      try {
        await handle.describe();
        return this.settle(ctx, draftId, mode, { state: 'started' });
      } catch (e) {
        if (!(e instanceof WorkflowNotFoundError))
          return this.defer(ctx, draftId, prep.attempts, e);
      }
      if (prep.expired) {
        // Only the leased reconciler gives up; a replay past the window just looks.
        if (mode === 'now') return { state: 'pending' };
        return this.settle(ctx, draftId, mode, { state: 'refused', reason: NEVER_STARTED });
      }
    }
    const token = signEnvelope(
      {
        runId: d.planning_run_id,
        tenantId: ctx.scope.tenantId,
        exp: Math.floor(Date.now() / 1000) + d.limits.maxDurationSeconds + 3600,
      },
      this.env.WORKER_ENVELOPE_KEY,
    );
    try {
      // The draft's persisted route decides the queue (ADR-0081): a recovered ledger draft never
      // reaches a worker without the spend ledger.
      await this.temporal.workflow.start('planDraft', {
        taskQueue: taskQueueFor(d.execution_route, {
          base: this.env.TEMPORAL_TASK_QUEUE,
          ledger: this.env.TEMPORAL_PLANNING_TASK_QUEUE ?? this.env.SPEND_LEDGER_TASK_QUEUE,
        }),
        workflowId: planWorkflowId(d.planning_run_id),
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        args: [token, d.limits.maxDurationSeconds],
        workflowExecutionTimeout: `${d.limits.maxDurationSeconds + 600} seconds`,
      });
    } catch (e) {
      if (!(e instanceof WorkflowExecutionAlreadyStartedError)) {
        if (startFailure(e) !== 'refused') return this.defer(ctx, draftId, prep.attempts, e);
        this.log.error({ err: e, draftId }, 'planning workflow dispatch refused');
        return this.settle(ctx, draftId, mode, { state: 'refused', reason: REFUSED });
      }
    }
    return this.settle(ctx, draftId, mode, { state: 'started' });
  }

  /** Settles a still-pending record once (re-locked), failing the draft on a refusal. */
  private async settle(
    ctx: DispatchCtx,
    draftId: string,
    mode: 'now' | 'recover',
    v: { state: 'started' } | { state: 'refused'; reason: string },
  ): Promise<PlanDispatchResult> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const rec = await trx
        .selectFrom('plan_dispatches')
        .select('state')
        .where('draft_id', '=', draftId)
        .forUpdate()
        .executeTakeFirst();
      if (rec?.state !== 'pending') return { state: 'settled' as const };
      const d = await this.draft(trx, draftId, true);
      await this.settleRow(trx, ctx, d, mode, v);
      return { state: v.state };
    });
  }

  private async settleRow(
    trx: Trx,
    ctx: DispatchCtx,
    d: DraftRow,
    mode: 'now' | 'recover',
    v: { state: 'started' } | { state: 'refused'; reason: string },
  ) {
    await trx
      .updateTable('plan_dispatches')
      .set({
        state: v.state,
        settled_at: new Date(),
        ...(v.state === 'refused' ? { last_error: v.reason } : {}),
      })
      .where('draft_id', '=', d.id)
      .where('state', '=', 'pending')
      .execute();
    const actor = {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      actorType: ctx.actorType,
      correlationId: ctx.correlationId,
      resourceType: 'plan_draft',
      resourceId: d.id,
    };
    if (v.state === 'started') {
      if (mode === 'recover')
        await recordChange(trx, {
          ...actor,
          action: 'plan_draft.dispatch_recovered',
          metadata: { planningRunId: d.planning_run_id, executionRoute: d.execution_route },
          event: {
            type: 'PlanDraftDispatchRecovered',
            version: 1,
            payload: { draftId: d.id, objectiveId: d.objective_id },
          },
        });
      return;
    }
    // Nothing was started, so nothing was generated or billed: usage is a measured zero.
    const failed = await trx
      .updateTable('plan_drafts')
      .set({
        status: 'failed',
        failure_reason: v.reason,
        usage_measured: true,
        updated_by: ctx.scope.userId,
      })
      .where('id', '=', d.id)
      .where('status', 'in', ['draft', 'generating'])
      .executeTakeFirst();
    if (Number(failed.numUpdatedRows) === 0) return;
    await recordChange(trx, {
      ...actor,
      action: 'plan_draft.failed',
      metadata: { dispatch: 'refused', usageMeasured: true },
      event: {
        type: 'PlanDraftFailed',
        version: 1,
        payload: { draftId: d.id, objectiveId: d.objective_id },
      },
    });
  }

  /** Inconclusive: the record stays pending and is looked at again after a backoff. */
  private async defer(
    ctx: DispatchCtx,
    draftId: string,
    attempts: number,
    e: unknown,
  ): Promise<PlanDispatchResult> {
    this.log.warn({ err: e, draftId }, 'planning dispatch inconclusive; retried later');
    const backoff = Math.min(30 * 2 ** attempts, 600);
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 2000) || 'unknown error';
    await withTenantTx(this.db, ctx.scope, (trx) =>
      trx
        .updateTable('plan_dispatches')
        .set({
          attempts: sql<number>`attempts + 1`,
          last_error: message,
          due_at: sql<Date>`now() + make_interval(secs => ${backoff})`,
        })
        .where('draft_id', '=', draftId)
        .where('state', '=', 'pending')
        .execute(),
    );
    return { state: 'pending' };
  }

  // ------------------------------------------------------------------ read
  async getDraft(scope: TenantScope, id: string) {
    return withTenantTx(this.db, scope, (trx) => this.full(trx, id));
  }

  // ponytail: drafts per objective are few; newest 50, unpaginated.
  async listDrafts(scope: TenantScope, objectiveId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('objectives')
          .select('id')
          .where('id', '=', objectiveId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('plan_drafts as d')
        .selectAll('d')
        .leftJoin('plan_dispatches as p', 'p.draft_id', 'd.id')
        .select(['p.state as dispatch_state', 'p.attempts as dispatch_attempts'])
        .select((eb) =>
          eb
            .selectFrom('plan_drafts as n')
            .whereRef('n.retry_of', '=', 'd.id')
            .select('n.id')
            .as('replaced_by'),
        )
        .select((eb) =>
          eb
            .selectFrom('plan_draft_tasks as t')
            .whereRef('t.draft_id', '=', 'd.id')
            .select((e) => e.fn.countAll<string>().as('n'))
            .as('task_count'),
        )
        .where('d.objective_id', '=', objectiveId)
        .orderBy('d.created_at', 'desc')
        .orderBy('d.id', 'desc')
        .limit(50)
        .execute();
      const charges = await this.charges(
        trx,
        rows.filter((r) => r.status === 'cancelled').map((r) => r.id),
      );
      const pools = await this.poolNames(
        trx,
        rows.map((r) => r.worker_pool_id),
      );
      const items: In<typeof PlanDraftSummary>[] = rows.map((r) => ({
        ...base(
          r,
          r.dispatch_state
            ? { state: r.dispatch_state, attempts: Number(r.dispatch_attempts ?? 0) }
            : null,
          charges.get(r.id),
          r.replaced_by ?? null,
          pools.get(r.worker_pool_id ?? '') ?? null,
        ),
        taskCount: Number(r.task_count ?? 0),
      }));
      return { items };
    });
  }

  // ------------------------------------------------------------------ cancel (ADR-0091)
  /**
   * Withdraws a plan that is still being drafted or generated, before it spends more. Only its
   * creator or an owner/admin; If-Match on the draft version (412 when stale); a ready, failed or
   * applied draft is refused (409); cancelling a cancelled draft returns it unchanged.
   *
   * Under the draft's generation lock — the same lock every model-call authorization of its
   * planning run takes (database fence) — the draft becomes `cancelled` and a pending hand-off
   * `cancelled`, so neither the after-commit dispatch, a client replay nor the reconciler starts
   * it, and a worker that starts anyway is refused before its first call. Whether a call had
   * already been authorized is recorded: then it may be in flight, its charge stays on the
   * ledger and its late result never becomes tasks; otherwise no model was called (usage is a
   * measured zero).
   */
  async cancelDraft(ctx: Ctx, id: string, expected: number, role: Role) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      // Lock order: generation lock, dispatch record, draft (the dispatch takes the last two in
      // the same order; a call authorization takes the generation lock before the draft's key).
      await sql`SELECT plan_generation_lock(${id}::uuid)`.execute(trx);
      const rec = await trx
        .selectFrom('plan_dispatches')
        .select('state')
        .where('draft_id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      const d = await this.draft(trx, id, true);
      if (d.created_by !== ctx.scope.userId && role !== 'owner' && role !== 'admin')
        throw new DomainError(
          'forbidden',
          'Only the person who drafted this plan, or an owner or admin, can cancel its generation.',
        );
      if (d.status === 'cancelled') return this.full(trx, id);
      this.stale(d, expected);
      if (d.status !== 'draft' && d.status !== 'generating')
        throw new DomainError(
          'conflict',
          `Only a plan that is still being generated can be cancelled; this one is ${d.status}.`,
        );
      const authorized = await trx
        .selectFrom('model_spend_reservations')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('plan_draft_id', '=', id)
        .executeTakeFirstOrThrow();
      const afterCall = Number(authorized.n) > 0;
      await trx
        .updateTable('plan_drafts')
        .set({
          status: 'cancelled',
          cancelled_at: new Date(),
          cancelled_by: ctx.scope.userId,
          cancelled_after_call: afterCall,
          // No call was ever authorized, and none can be now: nothing was spent.
          ...(afterCall ? {} : { usage_measured: true }),
          updated_by: ctx.scope.userId,
        })
        .where('id', '=', id)
        .execute();
      if (rec?.state === 'pending')
        await trx
          .updateTable('plan_dispatches')
          .set({
            state: 'cancelled',
            settled_at: new Date(),
            last_error: 'The plan was cancelled before its hand-off was confirmed.',
          })
          .where('draft_id', '=', id)
          .where('state', '=', 'pending')
          .execute();
      await this.audit(
        trx,
        ctx,
        'plan_draft.cancelled',
        'plan_draft',
        id,
        {
          fromStatus: d.status,
          fromVersion: expected,
          afterCall,
          dispatch: rec?.state ?? null,
          planningRunId: d.planning_run_id,
        },
        'PlanDraftCancelled',
        { draftId: id, objectiveId: d.objective_id },
      );
      return this.full(trx, id);
    });
  }

  // ------------------------------------------------------------------ queue dismissal (ADR-0095)
  /**
   * Removes a ready plan from the caller's own work queue for the draft version in If-Match.
   * Only a recipient of the item may (its creator while they can apply it, otherwise owners and
   * admins; anyone else 403). A stale version is 412, a draft that is no longer ready 409.
   * Dismissing again returns the same dismissal. The draft, its tasks and everyone else's queue
   * are unchanged, and nothing starts.
   */
  async dismissFromQueue(
    ctx: Ctx,
    id: string,
    expected: number,
    role: Role,
    /** ADR-0139: the assignment revision the caller saw, when they sent it. */
    seenRevision?: number,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      // Locked: a dismissal serializes with a handoff, so it binds to the episode it was made in.
      const d = await this.draft(trx, id, true);
      const revision = (await currentReviewRoute(trx, d)).assignment?.revision ?? 0;
      if (!(await receivesPlan(trx, d, ctx.scope.userId, role)))
        throw new DomainError(
          'forbidden',
          'Only the person this plan waits for can dismiss it from their queue: its creator or the teammate it was handed to, or owners and admins when that person can no longer apply plans.',
        );
      if (seenRevision !== undefined && seenRevision !== revision)
        throw new DomainError(
          'precondition_failed',
          'This plan was handed off since you saw it. Reload your queue; nothing was dismissed.',
          { revision },
        );
      const mine = () =>
        trx
          .selectFrom('plan_draft_queue_dismissals')
          .select(['draft_id', 'draft_version', 'assignment_revision', 'dismissed_at'])
          .where('draft_id', '=', id)
          .where('draft_version', '=', expected)
          .where('assignment_revision', '=', revision)
          .where('user_id', '=', ctx.scope.userId)
          .executeTakeFirst();
      const view = (r: {
        draft_id: string;
        draft_version: number;
        assignment_revision: number;
        dismissed_at: Date;
      }) => ({
        draftId: r.draft_id,
        draftVersion: r.draft_version,
        assignmentRevision: r.assignment_revision,
        dismissedAt: iso(r.dismissed_at),
      });
      const prior = await mine();
      if (prior) return view(prior);
      this.stale(d, expected);
      // ADR-0103: a failed plan waits in the queue too, until it is generated again or dismissed.
      if (d.status !== 'ready' && d.status !== 'failed')
        throw new DomainError(
          'conflict',
          `Only a ready or failed plan waits in the queue; this one is ${d.status}.`,
        );
      await trx
        .insertInto('plan_draft_queue_dismissals')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          draft_id: id,
          draft_version: d.version,
          assignment_revision: revision,
          user_id: ctx.scope.userId,
        })
        .execute();
      await this.audit(
        trx,
        ctx,
        'plan_draft.queue_dismissed',
        'plan_draft',
        id,
        {
          draftVersion: d.version,
          assignmentRevision: revision,
          objectiveId: d.objective_id,
          status: d.status,
        },
        'PlanDraftQueueDismissed',
        { draftId: id, objectiveId: d.objective_id, draftVersion: d.version },
      );
      const row = await mine();
      if (!row) throw new Error('queue dismissal was not recorded');
      return view(row);
    });
  }

  // ------------------------------------------------------------------ review handoff (ADR-0139)
  /** Who a plan's queue item waits for, and whether the caller may hand it off. */
  async review(scope: TenantScope, id: string, role: Role) {
    return withTenantTx(this.db, scope, async (trx) =>
      reviewView(trx, scope.userId, role, await this.draft(trx, id)),
    );
  }

  /** Hands a ready plan's review to a teammate (If-Match: the draft version). */
  async handOffReview(
    ctx: Ctx,
    id: string,
    expected: number,
    role: Role,
    input: In<typeof PlanReviewHandoff>,
  ) {
    return withTenantTx(this.db, ctx.scope, (trx) =>
      handOffReview(trx, ctx, role, id, expected, input),
    );
  }

  /** ADR-0153: answers a handoff's question and returns the plan (If-Match: the draft version). */
  async answerReview(
    ctx: Ctx,
    id: string,
    expected: number,
    role: Role,
    input: In<typeof PlanReviewAnswer>,
  ) {
    return withTenantTx(this.db, ctx.scope, (trx) =>
      answerReview(trx, ctx, role, id, expected, input),
    );
  }

  // ------------------------------------------------------------------ edit
  private stale(d: DraftRow, expected: number) {
    if (d.version !== expected)
      throw new DomainError(
        'precondition_failed',
        'The plan draft changed since you loaded it. Reload and retry.',
        { etag: `"${d.version}"` },
      );
  }

  async updateDraft(ctx: Ctx, id: string, expected: number, input: In<typeof PlanDraftUpdate>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.draft(trx, id, true);
      this.stale(d, expected);
      if (d.status !== 'ready')
        throw new DomainError(
          'conflict',
          `Only a ready plan draft can be edited; this one is ${d.status}.`,
        );
      const current = await this.tasks(trx, id);
      const byKey = new Map(current.map((t) => [t.key, t]));
      for (const e of input.tasks)
        if (!byKey.has(e.key))
          throw new DomainError('validation_failed', `The draft has no task ${e.key}.`, {
            errors: [{ path: 'tasks', message: `unknown key ${e.key}` }],
          });
      // The graph after the edits: dependencies name tasks of this draft, without cycles.
      const next = current.map((t) => {
        const e = input.tasks.find((x) => x.key === t.key);
        return { key: t.key, dependsOn: e?.dependsOn ?? t.depends_on };
      });
      for (const t of next)
        for (const k of t.dependsOn)
          if (!byKey.has(k) || k === t.key)
            throw new DomainError(
              'validation_failed',
              `Task ${t.key} cannot depend on ${k}: ${k === t.key ? 'itself' : 'no such task in this draft'}.`,
              { errors: [{ path: 'tasks', message: `invalid dependency ${t.key} → ${k}` }] },
            );
      const loop = planCycle(next);
      if (loop)
        throw new DomainError(
          'conflict',
          `These dependencies would form a cycle (${loop.join(' → ')}).`,
        );
      // ADR-0103: a task maps only to requirements selected for this draft; a requirement newly
      // mapped must still be agreed (an existing mapping may stay, to be corrected later).
      // ADR-0114: or to a successor a person remapped that very task to.
      if (input.tasks.some((e) => e.requirementIds !== undefined)) {
        const snapshot = await this.requirements(trx, id);
        const byId = new Map(snapshot.map((r) => [r.id, r]));
        const amended = snapshot.length ? await this.amendments(trx, id) : [];
        for (const e of input.tasks) {
          if (!e.requirementIds) continue;
          const had = new Set(byKey.get(e.key)?.requirement_ids ?? []);
          for (const rid of e.requirementIds) {
            const a = amended.find((x) => x.successorId === rid && x.taskKeys.includes(e.key));
            const r =
              byId.get(rid) ??
              (a
                ? { id: rid, key: a.successorKey, currentStatus: a.successorCurrentStatus }
                : null);
            if (!r)
              throw new DomainError(
                'validation_failed',
                `Task ${e.key} can map only to requirements selected for this plan.`,
                { errors: [{ path: 'tasks', message: `requirement ${rid} is not in this plan` }] },
              );
            if (!had.has(rid) && r.currentStatus !== 'agreed')
              throw new DomainError(
                'plan_requirement_unavailable',
                `${r.key} is ${r.currentStatus}; map task ${e.key} to agreed requirements only.`,
                { requirementId: r.id, key: r.key, status: r.currentStatus },
              );
          }
        }
      }
      for (const e of input.tasks) {
        const set: Partial<{
          title: string;
          description: string;
          acceptance_criteria: string;
          depends_on: string[];
          selected: boolean;
          requirement_ids: string[];
        }> = {};
        if (e.title !== undefined) set.title = e.title;
        if (e.description !== undefined) set.description = e.description;
        if (e.acceptanceCriteria !== undefined)
          set.acceptance_criteria = JSON.stringify(e.acceptanceCriteria);
        if (e.dependsOn !== undefined) set.depends_on = [...new Set(e.dependsOn)];
        if (e.selected !== undefined) set.selected = e.selected;
        if (e.requirementIds !== undefined) set.requirement_ids = e.requirementIds;
        await trx
          .updateTable('plan_draft_tasks')
          .set(set)
          .where('draft_id', '=', id)
          .where('key', '=', e.key)
          .execute();
      }
      await trx
        .updateTable('plan_drafts')
        .set({ updated_by: ctx.scope.userId })
        .where('id', '=', id)
        .execute();
      await this.audit(
        trx,
        ctx,
        'plan_draft.updated',
        'plan_draft',
        id,
        {
          keys: input.tasks.map((t) => t.key),
          fromVersion: expected,
        },
        'PlanDraftUpdated',
        { draftId: id, objectiveId: d.objective_id },
      );
      return this.full(trx, id);
    });
  }

  // ------------------------------------------------------------------ successor remap (ADR-0114)
  /**
   * "Use agreed successor": the chosen proposed tasks of a ready draft stop mapping to a
   * superseded requirement of its snapshot and map to the requirement that replaced it. The
   * person names both; the successor must still be the agreed requirement that replaces that
   * predecessor in the draft's project (read FOR SHARE, so a concurrent supersession or edit of
   * it is ordered with this). Each chosen task must map to the predecessor now. The decision is
   * recorded (predecessor, successor as agreed now, tasks, person, draft version); the planner's
   * snapshot is untouched. If-Match on the draft (412); not ready 409; `task.write` (controller).
   */
  async remapToSuccessor(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof PlanDraftSuccessorRemap>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.draft(trx, id, true);
      this.stale(d, expected);
      if (d.status !== 'ready')
        throw new DomainError(
          'conflict',
          `Only a ready plan draft can be edited; this one is ${d.status}.`,
        );
      const pred = (await this.requirements(trx, id)).find((r) => r.id === input.predecessorId);
      if (!pred)
        throw new DomainError(
          'validation_failed',
          'Only a requirement this plan was drafted against can be replaced in it.',
          { errors: [{ path: 'predecessorId', message: 'not a requirement of this plan' }] },
        );
      const succ = await trx
        .selectFrom('requirements')
        .select(['id', 'project_id', 'key', 'statement', 'status', 'version', 'replaces_id'])
        .where('id', '=', input.successorId)
        .forShare()
        .executeTakeFirst();
      // Another project's requirement (even with the expected key), another tenant's id and an
      // unrelated one read alike.
      if (!succ || succ.replaces_id !== pred.id || succ.project_id !== d.project_id)
        throw new DomainError(
          'plan_requirement_unavailable',
          `The requirement named is not the one that replaced ${pred.key} in ${d.project_name}.`,
          { requirementId: pred.id, key: pred.key, status: pred.currentStatus },
        );
      if (succ.status !== 'agreed')
        throw new DomainError(
          'plan_requirement_unavailable',
          `${succ.key}, which replaced ${pred.key}, is ${succ.status}; it must be agreed before tasks are mapped to it.`,
          { requirementId: succ.id, key: succ.key, status: succ.status },
        );
      const byKey = new Map((await this.tasks(trx, id)).map((t) => [t.key, t]));
      for (const key of input.taskKeys) {
        const t = byKey.get(key);
        if (!t)
          throw new DomainError('validation_failed', `The draft has no task ${key}.`, {
            errors: [{ path: 'taskKeys', message: `unknown key ${key}` }],
          });
        if (!t.requirement_ids.includes(pred.id))
          throw new DomainError(
            'validation_failed',
            `Task ${key} does not map to ${pred.key}; only tasks that do can move to ${succ.key}.`,
            { errors: [{ path: 'taskKeys', message: `${key} does not map to ${pred.key}` }] },
          );
      }
      const amendment = await trx
        .insertInto('plan_draft_requirement_amendments')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          draft_id: id,
          draft_version: d.version,
          predecessor_id: pred.id,
          successor_id: succ.id,
          successor_key: succ.key,
          successor_version: succ.version,
          successor_statement: succ.statement,
          task_keys: input.taskKeys,
          created_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      for (const key of input.taskKeys) {
        const cur = byKey.get(key)?.requirement_ids ?? [];
        const next = [...new Set(cur.map((r) => (r === pred.id ? succ.id : r)))];
        await trx
          .updateTable('plan_draft_tasks')
          .set({ requirement_ids: next })
          .where('draft_id', '=', id)
          .where('key', '=', key)
          .execute();
      }
      await trx
        .updateTable('plan_drafts')
        .set({ updated_by: ctx.scope.userId })
        .where('id', '=', id)
        .execute();
      await this.audit(
        trx,
        ctx,
        'plan_draft.requirement_remapped',
        'plan_draft',
        id,
        {
          amendmentId: amendment.id,
          predecessorId: pred.id,
          successorId: succ.id,
          successorVersion: succ.version,
          taskKeys: input.taskKeys,
          fromVersion: expected,
        },
        'PlanDraftRequirementRemapped',
        { draftId: id, objectiveId: d.objective_id, predecessorId: pred.id, successorId: succ.id },
      );
      return this.full(trx, id);
    });
  }

  private async servedObjectiveVersion(trx: Trx, d: DraftRow) {
    const c = await trx
      .selectFrom('plan_draft_objective_confirmations')
      .select((eb) => eb.fn.max('to_objective_version').as('v'))
      .where('draft_id', '=', d.id)
      .executeTakeFirst();
    return c?.v ?? d.objective_version;
  }

  // ------------------------------------------------------------------ objective review (ADR-0148)
  /**
   * "Review objective changes": a person confirms that the ready plan, with its human edits,
   * serves the objective at the version they compared. If-Match on the draft (412: edited in
   * another tab meanwhile); `fromObjectiveVersion` must be the revision the plan serves now and
   * `toObjectiveVersion` the objective's current version (412 otherwise: it changed again). The
   * objective must be open and the project still linked and not archived (409). Under the draft
   * lock and the objective and project rows FOR SHARE, one immutable row records the person,
   * the draft version reviewed, both objective versions and the objective text confirmed; the
   * draft's version moves on. The planner's snapshot is untouched; no task, no model call.
   */
  async confirmObjective(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof PlanDraftObjectiveConfirm>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await this.draft(trx, id, true);
      this.stale(d, expected);
      if (d.status !== 'ready')
        throw new DomainError(
          'conflict',
          `Only a ready plan draft can be confirmed against its objective; this one is ${d.status}.`,
        );
      const o = await trx
        .selectFrom('objectives')
        .select(['version', 'status', 'title', 'description'])
        .where('id', '=', d.objective_id)
        .forShare()
        .executeTakeFirstOrThrow();
      const serves = await this.servedObjectiveVersion(trx, d);
      if (input.fromObjectiveVersion !== serves)
        throw new DomainError(
          'precondition_failed',
          `This plan's objective revision was confirmed since you opened it (it serves version ${serves} now). Reload and review again; nothing was confirmed.`,
          { servesObjectiveVersion: serves },
        );
      if (input.toObjectiveVersion !== o.version)
        throw new DomainError(
          'precondition_failed',
          `The objective changed again since you compared it (version ${input.toObjectiveVersion}, now ${o.version}). Reload and review the latest change; nothing was confirmed.`,
          { objectiveVersion: o.version },
        );
      if (o.status === 'achieved' || o.status === 'abandoned')
        throw new DomainError(
          'plan_scope_unavailable',
          `The objective is ${o.status}; its plan can no longer be confirmed or applied.`,
          { objectiveStatus: o.status },
        );
      const project = await trx
        .selectFrom('projects')
        .select(['objective_id', 'status'])
        .where('id', '=', d.project_id)
        .forShare()
        .executeTakeFirstOrThrow();
      if (project.objective_id !== d.objective_id || project.status === 'archived')
        throw new DomainError(
          'plan_scope_unavailable',
          `${d.project_name} is ${project.status === 'archived' ? 'archived' : 'no longer linked to this objective'}; its plan cannot be confirmed.`,
          { projectStatus: project.status },
        );
      const row = await trx
        .insertInto('plan_draft_objective_confirmations')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          draft_id: id,
          draft_version: d.version,
          from_objective_version: serves,
          to_objective_version: o.version,
          objective_title: o.title,
          objective_description: o.description,
          confirmed_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await trx
        .updateTable('plan_drafts')
        .set({ updated_by: ctx.scope.userId })
        .where('id', '=', id)
        .execute();
      await this.audit(
        trx,
        ctx,
        'plan_draft.objective_confirmed',
        'plan_draft',
        id,
        {
          confirmationId: row.id,
          draftVersion: d.version,
          fromObjectiveVersion: serves,
          toObjectiveVersion: o.version,
        },
        'PlanDraftObjectiveConfirmed',
        { draftId: id, objectiveId: d.objective_id, toObjectiveVersion: o.version },
      );
      return this.full(trx, id);
    });
  }

  // ------------------------------------------------------------------ apply
  /**
   * Creates the selected draft tasks as `proposed` tasks (source plan_draft) and their
   * dependencies, all or nothing. Idempotent: applying an applied draft returns it unchanged.
   * Refuses a stale draft (412), a changed objective, an unlinked project, an empty selection,
   * a selected task that depends on an unselected one, and cycles (409).
   */
  async applyDraft(trx: Trx, ctx: Ctx, id: string, expected: number) {
    const d = await this.draft(trx, id, true);
    if (d.status === 'applied') return this.full(trx, id);
    this.stale(d, expected);
    if (d.status !== 'ready')
      throw new DomainError(
        'conflict',
        `Only a ready plan draft can be applied; this one is ${d.status}.`,
      );
    // ADR-0148: locked, so an objective change or unlink committed meanwhile is ordered with this.
    const o = await trx
      .selectFrom('objectives')
      .select(['version', 'status'])
      .where('id', '=', d.objective_id)
      .forShare()
      .executeTakeFirstOrThrow();
    const serves = await this.servedObjectiveVersion(trx, d);
    if (o.version !== serves)
      throw new DomainError(
        'plan_objective_changed',
        `The objective changed since this plan was ${serves === d.objective_version ? 'drafted' : 'last confirmed'} (version ${serves}, now ${o.version}). Review the objective changes to keep this plan, or draft a new plan from the current objective.`,
        {
          objectiveVersion: o.version,
          draftObjectiveVersion: d.objective_version,
          servesObjectiveVersion: serves,
        },
      );
    if (o.status === 'achieved' || o.status === 'abandoned')
      throw new DomainError(
        'plan_scope_unavailable',
        `The objective is ${o.status}; its plan cannot be applied.`,
        { objectiveStatus: o.status },
      );
    const project = await trx
      .selectFrom('projects')
      .select(['objective_id'])
      .where('id', '=', d.project_id)
      .forShare()
      .executeTakeFirstOrThrow();
    if (project.objective_id !== d.objective_id)
      throw new DomainError(
        'conflict',
        `${d.project_name} is no longer linked to this objective; its plan cannot be applied.`,
      );
    const all = await this.tasks(trx, id);
    const chosen = all.filter((t) => t.selected);
    if (chosen.length === 0)
      throw new DomainError('conflict', 'Select at least one task to apply.');
    const selectedKeys = new Set(chosen.map((t) => t.key));
    for (const t of chosen)
      for (const k of t.depends_on)
        if (!selectedKeys.has(k))
          throw new DomainError(
            'conflict',
            `"${t.title}" depends on ${k}, which is not selected. Select it too or remove the dependency.`,
          );
    const loop = planCycle(chosen.map((t) => ({ key: t.key, dependsOn: t.depends_on })));
    if (loop) throw cycle(`planned tasks (${loop.join(' → ')})`);
    // ADR-0103: every requirement an included task maps to must still be an agreed requirement
    // of the project. FOR SHARE orders this apply with a concurrent supersession: one that
    // committed first is seen here and refuses the whole apply (nothing is created).
    const mapped = [...new Set(chosen.flatMap((t) => t.requirement_ids))];
    const reqs = mapped.length
      ? await trx
          .selectFrom('requirements')
          .select(['id', 'project_id', 'key', 'status'])
          .where('id', 'in', mapped)
          .forShare()
          .execute()
      : [];
    const reqById = new Map(reqs.map((r) => [r.id, r]));
    // ADR-0114: a mapping outside the snapshot is a successor a person remapped that task to.
    const snapshotIds = new Set(
      (
        await trx
          .selectFrom('plan_draft_requirements')
          .select('requirement_id')
          .where('draft_id', '=', id)
          .execute()
      ).map((r) => r.requirement_id),
    );
    const outside = chosen.some((t) => t.requirement_ids.some((r) => !snapshotIds.has(r)));
    const amended = outside ? await this.amendments(trx, id) : [];
    for (const t of chosen)
      for (const rid of t.requirement_ids)
        if (
          !snapshotIds.has(rid) &&
          !amended.some((a) => a.successorId === rid && a.taskKeys.includes(t.key))
        )
          throw new DomainError(
            'plan_requirement_unavailable',
            `"${t.title}" is mapped to a requirement this plan was neither drafted against nor amended to. Change the task's requirements, then apply.`,
            { taskKey: t.key, requirementId: rid, key: null, status: null },
          );
    for (const t of chosen)
      for (const rid of t.requirement_ids) {
        const r = reqById.get(rid);
        if (!r || r.project_id !== d.project_id || r.status !== 'agreed')
          throw new DomainError(
            'plan_requirement_unavailable',
            `"${t.title}" is mapped to ${r?.key ?? 'a requirement'}, which is ${r ? (r.project_id !== d.project_id ? 'no longer in this project' : r.status) : 'no longer available'}. Change the task's requirements, then apply.`,
            { taskKey: t.key, requirementId: rid, key: r?.key ?? null, status: r?.status ?? null },
          );
      }

    const created = new Map<string, string>();
    for (const t of chosen) {
      const row = await trx
        .insertInto('tasks')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          project_id: d.project_id,
          title: t.title,
          description: t.description,
          acceptance_criteria: JSON.stringify(t.acceptance_criteria),
          assignee_agent_id: null,
          source: 'plan_draft',
          source_ref: d.id,
          created_by: ctx.scope.userId,
        })
        .returning(['id', 'title'])
        .executeTakeFirstOrThrow();
      created.set(t.key, row.id);
      await this.audit(
        trx,
        ctx,
        'task.created',
        'task',
        row.id,
        { projectId: d.project_id, title: row.title, source: 'plan_draft', sourceRef: d.id },
        'TaskCreated',
        { taskId: row.id, projectId: d.project_id },
      );
    }
    for (const t of chosen)
      for (const k of t.depends_on) {
        const taskId = created.get(t.key);
        const dependsOnTaskId = created.get(k);
        // Every key was checked to be selected above, so both were created.
        if (!taskId || !dependsOnTaskId) throw new Error('planned dependency without a task');
        try {
          await trx
            .insertInto('task_dependencies')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: d.company_id,
              task_id: taskId,
              depends_on_task_id: dependsOnTaskId,
              reason: `Planned together in plan draft ${d.id}.`,
            })
            .execute();
        } catch (e) {
          if (isCheckViolation(e)) throw cycle('task dependencies');
          throw e;
        }
        await this.audit(
          trx,
          ctx,
          'task.dependency_added',
          'task',
          taskId,
          { dependsOnTaskId, reason: 'plan draft', draftId: d.id },
          'TaskDependencyAdded',
          { taskId, dependsOnTaskId },
        );
      }
    // ADR-0103: the approved mapping becomes trace links of the created tasks. A link records
    // traceability only; reviewer-cited coverage still comes from the acceptance receipt.
    let links = 0;
    for (const t of chosen)
      for (const rid of t.requirement_ids) {
        const taskId = created.get(t.key);
        if (!taskId) throw new Error('planned requirement link without a task');
        const link = await trx
          .insertInto('requirement_links')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: d.company_id,
            requirement_id: rid,
            subject_type: 'task',
            subject_id: taskId,
            created_by: ctx.scope.userId,
          })
          .returning(['id'])
          .executeTakeFirstOrThrow();
        links += 1;
        await this.audit(
          trx,
          ctx,
          'requirement.link_added',
          'requirement',
          rid,
          {
            linkId: link.id,
            subjectType: 'task',
            subjectId: taskId,
            source: 'plan_draft',
            draftId: d.id,
          },
          'RequirementLinked',
          { requirementId: rid, linkId: link.id, subjectType: 'task' },
        );
      }
    for (const [key, taskId] of created)
      await trx
        .updateTable('plan_draft_tasks')
        .set({ created_task_id: taskId })
        .where('draft_id', '=', id)
        .where('key', '=', key)
        .execute();
    await trx
      .updateTable('plan_drafts')
      .set({
        status: 'applied',
        applied_at: new Date(),
        applied_by: ctx.scope.userId,
        updated_by: ctx.scope.userId,
      })
      .where('id', '=', id)
      .execute();
    await this.audit(
      trx,
      ctx,
      'plan_draft.applied',
      'plan_draft',
      id,
      {
        objectiveId: d.objective_id,
        projectId: d.project_id,
        taskIds: [...created.values()],
        requirementLinks: links,
      },
      'PlanDraftApplied',
      { draftId: id, objectiveId: d.objective_id, taskIds: [...created.values()] },
    );
    return this.full(trx, id);
  }

  // ------------------------------------------------------------------ generate again (ADR-0103)
  /**
   * "Generate again" for a failed draft: a new draft and planning run for the same objective,
   * project, planner and selected requirements, created through `createDraft`, so the current
   * eligibility (objective, linked project, active planner, execution policy) and budget checks
   * apply. Only its creator or an owner/admin (403); If-Match on the failed draft (412); a draft
   * that is not failed is refused (409). Under the failed draft's row lock, a draft that was
   * already generated again answers with that replacement (`replaced`): a double submission
   * never creates two, and the unique `retry_of` backs it. The caller dispatches after commit.
   */
  async retryDraft(
    trx: Trx,
    ctx: Ctx,
    id: string,
    expected: number,
    role: Role,
  ): Promise<{ replaced: boolean; draft: In<typeof PlanDraft> }> {
    const d = await this.draft(trx, id, true);
    if (d.created_by !== ctx.scope.userId && role !== 'owner' && role !== 'admin')
      throw new DomainError(
        'forbidden',
        'Only the person who drafted this plan, or an owner or admin, can generate it again.',
      );
    const prior = await this.successor(trx, id);
    if (prior) return { replaced: true, draft: await this.full(trx, prior) };
    this.stale(d, expected);
    if (d.status !== 'failed')
      throw new DomainError(
        'conflict',
        `Only a plan whose generation failed can be generated again; this one is ${d.status}.`,
      );
    const reqs = await trx
      .selectFrom('plan_draft_requirements')
      .select('requirement_id')
      .where('draft_id', '=', id)
      .orderBy('position')
      .execute();
    const next = await this.createDraft(
      trx,
      ctx,
      d.objective_id,
      {
        projectId: d.project_id,
        agentId: d.agent_id,
        ...(reqs.length ? { requirementIds: reqs.map((r) => r.requirement_id) } : {}),
      },
      d.id,
    );
    await this.audit(
      trx,
      ctx,
      'plan_draft.retried',
      'plan_draft',
      d.id,
      { replacement: next.id, objectiveId: d.objective_id, fromVersion: expected },
      'PlanDraftRetried',
      { draftId: d.id, replacementId: next.id, objectiveId: d.objective_id },
    );
    return { replaced: false, draft: next };
  }
}
