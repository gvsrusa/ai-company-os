import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DeliveryCost,
  MonthlyUsage,
  ProjectSpendLimit,
  ProjectSpendTarget,
  SpendLimitUpdate,
  SpendTargetUpdate,
} from '@aicos/contracts';
import { DomainError, usdFromMicros } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';

const iso = (d: Date) => d.toISOString();
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const micros = (v: string | number | null) => (v === null ? null : Number(v));
/** Accepted tasks listed in a project drill-down, newest acceptance first. */
const DRILL_DOWN_TASKS = 200;

/** `YYYY-MM` → the UTC calendar month [start, end). Defaults to the current UTC month. */
export function utcMonth(month: string | undefined, now = new Date()) {
  const y = month ? Number(month.slice(0, 4)) : now.getUTCFullYear();
  const m = month ? Number(month.slice(5, 7)) : now.getUTCMonth() + 1;
  // setUTCFullYear, unlike Date.UTC, keeps years below 100 as given.
  const at = (year: number, monthIndex: number) => {
    const d = new Date(0);
    d.setUTCFullYear(year, monthIndex, 1);
    return d;
  };
  const start = at(y, m - 1);
  const end = at(y, m);
  return {
    month: `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}`,
    start,
    end,
    inProgress: start <= now && now < end,
  };
}

/**
 * Monthly spend by project (ADR-0051): the recorded run cost of one UTC calendar month next to
 * each project's advisory target. A run belongs to the month it was created in. A run whose
 * usage carries no cost figure is counted apart, never as zero spend; a measured zero is spend.
 * Planning runs (plan drafts, ADR-0062) are counted next to execution runs, and the target is
 * compared with their total. Cost per accepted task stays execution runs only. Targets never
 * block or slow a run.
 */
@Injectable()
export class UsageService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async month(
    scope: TenantScope,
    asked: string | undefined,
  ): Promise<z.infer<typeof MonthlyUsage>> {
    const period = utcMonth(asked);
    return withTenantTx(this.db, scope, async (trx) => {
      const runs = trx
        .selectFrom('agent_runs')
        .select([
          'project_id',
          sql<number>`count(*)::int`.as('runs'),
          // Integer micro-dollars; numeric keeps the sum exact, returned as text.
          sql<string>`coalesce(sum((usage->>'costMicros')::numeric)
                        FILTER (WHERE jsonb_typeof(usage->'costMicros') = 'number'), 0)::text`.as(
            'cost',
          ),
          sql<number>`count(*) FILTER (WHERE jsonb_typeof(usage->'costMicros') IS DISTINCT FROM 'number')::int`.as(
            'no_cost',
          ),
        ])
        .where('created_at', '>=', period.start)
        .where('created_at', '<', period.end)
        .groupBy('project_id')
        .as('u');
      // Planning runs (ADR-0062): drafts handed to the worker, once each, by project and the
      // month the draft was created in. Unknown usage is counted apart, never as zero.
      const plans = trx
        .selectFrom('plan_drafts')
        .select([
          'project_id',
          sql<number>`count(*)::int`.as('plans'),
          sql<string>`coalesce(sum((usage->>'costMicros')::numeric)
                        FILTER (WHERE usage_measured AND jsonb_typeof(usage->'costMicros') = 'number'), 0)::text`.as(
            'plan_cost',
          ),
          sql<number>`count(*) FILTER (WHERE NOT usage_measured OR jsonb_typeof(usage->'costMicros') IS DISTINCT FROM 'number')::int`.as(
            'plan_no_cost',
          ),
        ])
        .where('status', '!=', 'draft')
        .where('created_at', '>=', period.start)
        .where('created_at', '<', period.end)
        .groupBy('project_id')
        .as('pl');
      const rows = await trx
        .selectFrom('projects as p')
        .innerJoin('companies as c', 'c.id', 'p.company_id')
        .leftJoin(runs, 'u.project_id', 'p.id')
        .leftJoin(plans, 'pl.project_id', 'p.id')
        .leftJoin('project_spend_targets as s', 's.project_id', 'p.id')
        .leftJoin('project_spend_limits as hl', 'hl.project_id', 'p.id')
        .leftJoin('project_spend_months as lm', (j) =>
          j
            .onRef('lm.project_id', '=', 'p.id')
            .on('lm.month', '=', sql<string>`${period.month + '-01'}::date`),
        )
        .select([
          'p.id',
          'p.name',
          'p.company_id',
          'c.name as company_name',
          'u.runs',
          'u.cost',
          'u.no_cost',
          'pl.plans',
          'pl.plan_cost',
          'pl.plan_no_cost',
          's.monthly_target_micros',
          's.version',
          sql<string | null>`CASE WHEN hl.effective_month <= ${period.month + '-01'}::date
                               THEN hl.limit_micros::text END`.as('hard_limit'),
          'hl.version as hard_limit_version',
          sql<string | null>`hl.limit_micros::text`.as('stored_limit'),
          sql<string | null>`to_char(hl.effective_month, 'YYYY-MM')`.as('limit_from'),
          sql<string>`coalesce(lm.settled_micros, 0)::text`.as('ledger_settled'),
          sql<string>`coalesce(lm.held_micros, 0)::text`.as('ledger_held'),
        ])
        // Archived projects show only when they spent in the month or still carry a target.
        .where((eb) =>
          eb.or([
            eb('p.status', '!=', 'archived'),
            eb('u.runs', '>', 0),
            eb('pl.plans', '>', 0),
            eb('s.monthly_target_micros', 'is not', null),
            eb('hl.limit_micros', 'is not', null),
          ]),
        )
        .orderBy('c.name')
        .orderBy('p.name')
        .orderBy('p.id')
        .execute();
      const items = rows.map((r) => {
        const costMicros = Number(r.cost ?? 0);
        const planningCostMicros = Number(r.plan_cost ?? 0);
        return {
          companyId: r.company_id,
          companyName: r.company_name,
          projectId: r.id,
          projectName: r.name,
          runs: r.runs ?? 0,
          costMicros,
          runsWithoutCost: r.no_cost ?? 0,
          planningRuns: r.plans ?? 0,
          planningCostMicros,
          planningRunsWithoutCost: r.plan_no_cost ?? 0,
          totalCostMicros: costMicros + planningCostMicros,
          monthlyTargetMicros: micros(r.monthly_target_micros),
          targetVersion: r.version ?? 0,
          hardLimitMicros: micros(r.hard_limit),
          hardLimitVersion: r.hard_limit_version ?? 0,
          pendingHardLimit:
            r.stored_limit !== null && r.limit_from !== null && r.limit_from > period.month
              ? { limitMicros: Number(r.stored_limit), effectiveMonth: r.limit_from }
              : null,
          ledgerSettledMicros: Number(r.ledger_settled),
          ledgerHeldMicros: Number(r.ledger_held),
        };
      });
      const sum = (f: (i: (typeof items)[number]) => number) => items.reduce((n, i) => n + f(i), 0);
      return {
        month: period.month,
        periodStart: iso(period.start),
        periodEnd: iso(period.end),
        inProgress: period.inProgress,
        items,
        totals: {
          runs: sum((i) => i.runs),
          costMicros: sum((i) => i.costMicros),
          runsWithoutCost: sum((i) => i.runsWithoutCost),
          planningRuns: sum((i) => i.planningRuns),
          planningCostMicros: sum((i) => i.planningCostMicros),
          planningRunsWithoutCost: sum((i) => i.planningRunsWithoutCost),
          totalCostMicros: sum((i) => i.totalCostMicros),
        },
        generatedAt: iso(new Date()),
      };
    });
  }

  /**
   * Model cost per accepted task (OPS-002): tasks accepted in one UTC calendar month, by project,
   * with the recorded cost of every run created up to acceptance (all attempts, failed ones too).
   * A run without a cost figure is counted apart, never as zero; the average is taken over the
   * fully priced tasks only (at least one run, every run priced) and says how many those are.
   */
  async deliveryCost(
    scope: TenantScope,
    asked: string | undefined,
    projectId: string | undefined,
  ): Promise<z.infer<typeof DeliveryCost>> {
    const period = utcMonth(asked);
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        projectId &&
        !(await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', projectId)
          .executeTakeFirst())
      )
        throw notFound();
      // Accepted is terminal, so a task has one acceptance; max() guards against a re-entry.
      const accepted = sql`
        SELECT x.task_id, max(x.created_at) AS accepted_at
          FROM task_transitions x JOIN tasks t ON t.id = x.task_id
         WHERE x.to_state = 'accepted' AND t.state = 'accepted'
         GROUP BY x.task_id`;
      const rows = (
        await sql<{
          task_id: string;
          title: string;
          accepted_at: Date;
          project_id: string;
          project_name: string;
          company_id: string;
          company_name: string;
          runs: number;
          priced: number;
          cost: string;
        }>`
          SELECT a.task_id, t.title, a.accepted_at, p.id AS project_id, p.name AS project_name,
                 c.id AS company_id, c.name AS company_name,
                 count(r.id)::int AS runs,
                 count(r.id) FILTER (WHERE jsonb_typeof(r.usage->'costMicros') = 'number')::int AS priced,
                 coalesce(sum((r.usage->>'costMicros')::numeric)
                   FILTER (WHERE jsonb_typeof(r.usage->'costMicros') = 'number'), 0)::text AS cost
            FROM (${accepted}) a
            JOIN tasks t ON t.id = a.task_id
            JOIN projects p ON p.id = t.project_id
            JOIN companies c ON c.id = p.company_id
            LEFT JOIN agent_runs r ON r.task_id = t.id AND r.created_at <= a.accepted_at
           WHERE a.accepted_at >= ${period.start} AND a.accepted_at < ${period.end}
           GROUP BY a.task_id, t.title, a.accepted_at, p.id, p.name, c.id, c.name
           ORDER BY c.name, p.name, p.id, a.accepted_at DESC, a.task_id`.execute(trx)
      ).rows;
      const empty = () => ({
        accepted: 0,
        fullyPriced: 0,
        withoutRuns: 0,
        knownCostMicros: 0,
        runsWithoutCost: 0,
        pricedCost: 0,
      });
      type Acc = ReturnType<typeof empty>;
      const fold = (a: Acc, r: (typeof rows)[number]) => {
        const cost = Number(r.cost);
        const full = r.runs > 0 && r.priced === r.runs;
        a.accepted += 1;
        a.knownCostMicros += cost;
        a.runsWithoutCost += r.runs - r.priced;
        if (r.runs === 0) a.withoutRuns += 1;
        if (full) {
          a.fullyPriced += 1;
          a.pricedCost += cost;
        }
        return a;
      };
      const figures = ({ pricedCost, ...a }: Acc) => ({
        ...a,
        averageCostMicros: a.fullyPriced > 0 ? Math.round(pricedCost / a.fullyPriced) : null,
      });
      const byProject = new Map<string, { head: (typeof rows)[number]; acc: Acc }>();
      const total = empty();
      for (const r of rows) {
        const g = byProject.get(r.project_id) ?? { head: r, acc: empty() };
        fold(g.acc, r);
        fold(total, r);
        byProject.set(r.project_id, g);
      }

      let drillDown: z.infer<typeof DeliveryCost>['drillDown'] = null;
      if (projectId) {
        const mine = rows.filter((r) => r.project_id === projectId);
        const listed = mine.slice(0, DRILL_DOWN_TASKS);
        const attempts = listed.length
          ? await sql<{
              id: string;
              task_id: string;
              state: string;
              created_at: Date;
              cost: string | null;
            }>`
              SELECT r.id, r.task_id, r.state, r.created_at,
                     CASE WHEN jsonb_typeof(r.usage->'costMicros') = 'number'
                          THEN (r.usage->>'costMicros')::numeric::text END AS cost
                FROM agent_runs r JOIN (${accepted}) a ON a.task_id = r.task_id
               WHERE r.task_id IN (${sql.join(listed.map((r) => r.task_id))})
                 AND r.created_at <= a.accepted_at
               ORDER BY r.created_at, r.id`.execute(trx)
          : { rows: [] };
        drillDown = {
          projectId,
          truncated: mine.length > listed.length,
          tasks: listed.map((t) => ({
            taskId: t.task_id,
            title: t.title,
            acceptedAt: iso(new Date(t.accepted_at)),
            fullyPriced: t.runs > 0 && t.priced === t.runs,
            knownCostMicros: Number(t.cost),
            runsWithoutCost: t.runs - t.priced,
            attempts: attempts.rows
              .filter((a) => a.task_id === t.task_id)
              .map((a) => ({
                id: a.id,
                state: a.state,
                createdAt: iso(new Date(a.created_at)),
                costMicros: micros(a.cost),
              })),
          })),
        };
      }
      return {
        month: period.month,
        periodStart: iso(period.start),
        periodEnd: iso(period.end),
        inProgress: period.inProgress,
        items: [...byProject.values()].map(({ head, acc }) => ({
          companyId: head.company_id,
          companyName: head.company_name,
          projectId: head.project_id,
          projectName: head.project_name,
          ...figures(acc),
        })),
        totals: figures(total),
        drillDown,
        generatedAt: iso(new Date()),
      };
    });
  }

  /** Creates (If-Match "0") or replaces (If-Match current version) a project's target. */
  async putTarget(
    ctx: ActorCtx,
    projectId: string,
    expected: number,
    input: z.infer<typeof SpendTargetUpdate>,
  ): Promise<z.infer<typeof ProjectSpendTarget>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      const cur = await trx
        .selectFrom('project_spend_targets')
        .selectAll()
        .where('project_id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if ((cur?.version ?? 0) !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      const row = cur
        ? await trx
            .updateTable('project_spend_targets')
            .set({ monthly_target_micros: input.monthlyTargetMicros, updated_by: ctx.scope.userId })
            .where('id', '=', cur.id)
            .where('version', '=', expected)
            .returningAll()
            .executeTakeFirst()
        : await trx
            .insertInto('project_spend_targets')
            .values({
              tenant_id: ctx.scope.tenantId,
              company_id: project.company_id,
              project_id: projectId,
              monthly_target_micros: input.monthlyTargetMicros,
              created_by: ctx.scope.userId,
              updated_by: ctx.scope.userId,
            })
            .returningAll()
            .executeTakeFirst();
      if (!row)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      const view = {
        projectId,
        companyId: row.company_id,
        monthlyTargetMicros: micros(row.monthly_target_micros),
        version: row.version,
        updatedBy: row.updated_by,
        updatedAt: iso(row.updated_at),
      };
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'project_spend_target.updated',
        resourceType: 'project',
        resourceId: projectId,
        metadata: {
          from: cur?.version ?? 0,
          to: view.version,
          previousTargetMicros: cur ? micros(cur.monthly_target_micros) : null,
          monthlyTargetMicros: view.monthlyTargetMicros,
        },
        event: {
          type: 'ProjectSpendTargetUpdated',
          version: 1,
          payload: {
            companyId: row.company_id,
            projectId,
            monthlyTargetMicros: view.monthlyTargetMicros,
          },
        },
      });
      return view;
    });
  }

  // ------------------------------------------------------------------ hard limits (ADR-0069)

  /** The project's hard limit, this UTC month's ledger and the work behind each hold. */
  async getLimit(
    scope: TenantScope,
    projectId: string,
  ): Promise<z.infer<typeof ProjectSpendLimit>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      return this.limitView(trx, project.id, project.company_id);
    });
  }

  /**
   * Sets, changes or clears a project's hard monthly limit (If-Match; "0" creates). Changing a
   * limit that already binds this month applies now. A new limit applies now only when this
   * month's history is fully in the ledger; otherwise it applies from the next UTC month and
   * says why (`spend_history_unresolved`). A limit that applies now may not be below what the
   * month already settled plus what it holds (`spend_limit_below_obligations`).
   */
  async putLimit(
    ctx: ActorCtx,
    projectId: string,
    expected: number,
    input: z.infer<typeof SpendLimitUpdate>,
  ): Promise<z.infer<typeof ProjectSpendLimit>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      const month = await currentMonth(trx);
      // Serialize with reservations, including when the limit or month's head does not exist.
      // Always acquire the month lock before the limit row lock.
      await sql`SELECT auth.lock_project_spend_month(${project.company_id}, ${projectId})`.execute(
        trx,
      );
      const cur = await trx
        .selectFrom('project_spend_limits')
        .select([
          'id',
          'version',
          'limit_micros',
          sql<string | null>`to_char(effective_month, 'YYYY-MM')`.as('effective'),
        ])
        .where('project_id', '=', projectId)
        .forUpdate()
        .executeTakeFirst();
      if ((cur?.version ?? 0) !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      let effective: string | null = null;
      if (input.limitMicros !== null) {
        const bound = cur?.limit_micros != null ? cur.effective : null;
        if (bound !== null && bound !== undefined && bound <= month) effective = bound;
        else
          effective =
            (await unresolvedHistory(trx, projectId, month)).length === 0
              ? month
              : nextMonth(month);
        if (effective <= month) {
          const head = await ledgerHead(trx, projectId, month);
          if (head.settled + head.held > input.limitMicros)
            throw new DomainError(
              'spend_limit_below_obligations',
              `This month already has ${usdFromMicros(head.settled)} settled and ${usdFromMicros(head.held)} held; a hard limit below ${usdFromMicros(head.settled + head.held)} cannot apply now.`,
              { settledMicros: head.settled, heldMicros: head.held },
            );
        }
      }
      const values = {
        limit_micros: input.limitMicros,
        effective_month: effective === null ? null : `${effective}-01`,
        updated_by: ctx.scope.userId,
      };
      const row = cur
        ? await trx
            .updateTable('project_spend_limits')
            .set(values)
            .where('id', '=', cur.id)
            .where('version', '=', expected)
            .returning(['version', 'company_id'])
            .executeTakeFirst()
        : await trx
            .insertInto('project_spend_limits')
            .values({
              ...values,
              tenant_id: ctx.scope.tenantId,
              company_id: project.company_id,
              project_id: projectId,
              created_by: ctx.scope.userId,
            })
            .returning(['version', 'company_id'])
            .executeTakeFirst();
      if (!row)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      const view = await this.limitView(trx, projectId, project.company_id);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'project_spend_limit.updated',
        resourceType: 'project',
        resourceId: projectId,
        metadata: {
          from: cur?.version ?? 0,
          to: view.version,
          previousLimitMicros: cur ? micros(cur.limit_micros) : null,
          previousEffectiveMonth: cur?.effective ?? null,
          limitMicros: view.limitMicros,
          effectiveMonth: view.effectiveMonth,
          deferral: view.deferral?.code ?? null,
        },
        event: {
          type: 'ProjectSpendLimitUpdated',
          version: 1,
          payload: {
            companyId: row.company_id,
            projectId,
            limitMicros: view.limitMicros,
            effectiveMonth: view.effectiveMonth,
          },
        },
      });
      return view;
    });
  }

  private async limitView(
    trx: Transaction<Schema>,
    projectId: string,
    companyId: string,
  ): Promise<z.infer<typeof ProjectSpendLimit>> {
    const month = await currentMonth(trx);
    const limit = await trx
      .selectFrom('project_spend_limits')
      .select([
        'version',
        'limit_micros',
        'updated_at',
        sql<string | null>`to_char(effective_month, 'YYYY-MM')`.as('effective'),
      ])
      .where('project_id', '=', projectId)
      .executeTakeFirst();
    const head = await ledgerHead(trx, projectId, month);
    const holds = await sql<{
      id: string;
      state: 'held' | 'ambiguous';
      reserved: string;
      route: string;
      created_at: Date;
      note: string | null;
      run_kind: 'task_run' | 'planning_run';
      agent_run_id: string | null;
      task_id: string | null;
      task_title: string | null;
      plan_draft_id: string | null;
      objective_id: string | null;
      objective_title: string | null;
    }>`
      SELECT x.id, x.state, x.reserved_micros::text AS reserved, x.route, x.created_at, x.note,
             x.run_kind, x.agent_run_id, r.task_id, t.title AS task_title, x.plan_draft_id,
             d.objective_id, d.objective_title
        FROM model_spend_reservations x
        LEFT JOIN agent_runs r ON r.id = x.agent_run_id
        LEFT JOIN tasks t ON t.id = r.task_id
        LEFT JOIN plan_drafts d ON d.id = x.plan_draft_id
       WHERE x.project_id = ${projectId} AND x.month = ${`${month}-01`}::date
         AND x.state IN ('held','ambiguous') AND x.reserved_micros > 0
       ORDER BY x.created_at DESC, x.id
       LIMIT 100`.execute(trx);
    const limitMicros = limit ? micros(limit.limit_micros) : null;
    const effectiveMonth = limitMicros === null ? null : (limit?.effective ?? null);
    const active = effectiveMonth !== null && effectiveMonth <= month;
    let deferral: z.infer<typeof ProjectSpendLimit>['deferral'] = null;
    if (limitMicros !== null && !active && limit?.effective) {
      const open = await unresolvedHistory(trx, projectId, month);
      deferral = {
        code: 'spend_history_unresolved',
        message: open.length
          ? `This limit applies from ${monthWords(limit.effective)}: ${monthWords(month)} has spend the ledger cannot account for (${open.join('; ')}).`
          : `This limit applies from ${monthWords(limit.effective)}. ${monthWords(month)} is now fully accounted for; save the limit again to apply it now.`,
      };
    }
    return {
      projectId,
      companyId,
      limitMicros,
      effectiveMonth,
      activeThisMonth: active,
      deferral,
      version: limit?.version ?? 0,
      month,
      settledMicros: head.settled,
      heldMicros: head.held,
      availableMicros:
        active && limitMicros !== null ? Math.max(0, limitMicros - head.settled - head.held) : null,
      holds: holds.rows.flatMap((h) => {
        const source =
          h.run_kind === 'task_run' && h.agent_run_id && h.task_id
            ? {
                kind: 'task_run' as const,
                runId: h.agent_run_id,
                taskId: h.task_id,
                taskTitle: h.task_title ?? '',
              }
            : h.run_kind === 'planning_run' && h.plan_draft_id && h.objective_id
              ? {
                  kind: 'planning_run' as const,
                  draftId: h.plan_draft_id,
                  objectiveId: h.objective_id,
                  objectiveTitle: h.objective_title ?? '',
                }
              : null;
        return source
          ? [
              {
                reservationId: h.id,
                state: h.state,
                reservedMicros: Number(h.reserved),
                route: h.route,
                createdAt: iso(new Date(h.created_at)),
                note: h.note,
                source,
              },
            ]
          : [];
      }),
      updatedAt: limit ? iso(limit.updated_at) : null,
    };
  }
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const monthWords = (m: string) => `${MONTHS[Number(m.slice(5, 7)) - 1]} ${m.slice(0, 4)}`;

/** The database's current UTC month (the ledger's clock), as YYYY-MM. */
async function currentMonth(trx: Transaction<Schema>): Promise<string> {
  const r = await sql<{ m: string }>`
    SELECT to_char(date_trunc('month', now() AT TIME ZONE 'UTC'), 'YYYY-MM') AS m`.execute(trx);
  const m = r.rows[0]?.m;
  if (!m) throw new Error('the database returned no month');
  return m;
}

export function nextMonth(m: string): string {
  const y = Number(m.slice(0, 4));
  const mo = Number(m.slice(5, 7));
  return mo === 12
    ? `${String(y + 1).padStart(4, '0')}-01`
    : `${m.slice(0, 4)}-${String(mo + 1).padStart(2, '0')}`;
}

async function ledgerHead(trx: Transaction<Schema>, projectId: string, month: string) {
  const r = await trx
    .selectFrom('project_spend_months')
    .select([sql<string>`settled_micros::text`.as('s'), sql<string>`held_micros::text`.as('h')])
    .where('project_id', '=', projectId)
    .where(sql<boolean>`month = ${`${month}-01`}::date`)
    .executeTakeFirst();
  return { settled: Number(r?.s ?? 0), held: Number(r?.h ?? 0) };
}

/**
 * What keeps this UTC month's spend from being fully known (ADR-0069): work from before the
 * ledger existed that could have spent in the month (historical zero backfills included,
 * ADR-0062), and paid calls of the month whose cost is unknown (ambiguous holds, or paid calls
 * in flight without a bound). Empty when the ledger accounts for every call of the month.
 */
export async function unresolvedHistory(
  trx: Transaction<Schema>,
  projectId: string,
  month: string,
): Promise<string[]> {
  const start = `${month}-01`;
  const r = await sql<{ runs: number; plans: number; uncertain: number }>`
    SELECT
      (SELECT count(*)::int FROM agent_runs a
        WHERE a.project_id = ${projectId} AND a.created_at < model_spend_ledger_since()
          AND (a.ended_at IS NULL OR a.ended_at >= ${start}::date::timestamp AT TIME ZONE 'UTC')) AS runs,
      (SELECT count(*)::int FROM plan_drafts d
        WHERE d.project_id = ${projectId} AND d.status <> 'draft'
          AND d.created_at < model_spend_ledger_since()
          AND (d.generated_at IS NULL OR d.generated_at >= ${start}::date::timestamp AT TIME ZONE 'UTC')) AS plans,
      (SELECT count(*)::int FROM model_spend_reservations x
        WHERE x.project_id = ${projectId} AND x.month = ${start}::date
          AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)
          AND (x.state = 'ambiguous' OR (x.state = 'held' AND x.prompt_token_bound IS NULL))) AS uncertain`.execute(
    trx,
  );
  const row = r.rows[0] ?? { runs: 0, plans: 0, uncertain: 0 };
  const out: string[] = [];
  const n = (k: number, one: string, many: string) => (k === 1 ? one : `${k} ${many}`);
  if (row.runs) out.push(`${n(row.runs, '1 run', 'runs')} from before spend was reserved per call`);
  if (row.plans)
    out.push(
      `${n(row.plans, '1 planning run', 'planning runs')} from before spend was reserved per call`,
    );
  if (row.uncertain)
    out.push(
      `${n(row.uncertain, '1 paid call', 'paid calls')} whose cost is unknown (it may have been billed)`,
    );
  return out;
}
