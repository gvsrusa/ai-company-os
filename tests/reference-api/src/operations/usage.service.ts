import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DeliveryCost,
  MonthlyUsage,
  OutstandingHoldPage,
  OutstandingHoldsQuery,
  ProjectSpendLimit,
  ProjectSpendTarget,
  SpendLimitUpdate,
  SpendTargetUpdate,
} from '@aicos/contracts';
import { DomainError, usdFromMicros } from '@aicos/domain';
import { parseOpenAICompatibleRoute } from '@aicos/agent-runtime';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { SpendLedgerWorkers, type LedgerWorkerState } from '../runtime/ledger-workers.js';
import type { ActorCtx } from '../common/actor-tx.js';
import type { CursorCodec } from '../common/cursor.js';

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
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(SpendLedgerWorkers) private readonly ledgerWorkers: SpendLedgerWorkers,
  ) {}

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
   * Model cost per accepted task (OPS-002, ADR-0090): tasks accepted in one UTC calendar month,
   * by project, with the known charge of every run created up to acceptance (all attempts, failed
   * ones too). A run in the spend ledger is priced from its physical calls' settlements, fallback
   * and failed calls and late reconciliations included; a run from before the ledger from its
   * recorded summary; the two are never added for the same calls. A run not accounted for is
   * counted apart, never as zero; the average is taken over fully priced tasks only (at least one
   * run, every run accounted for) and says how many those are. Reads only; changes nothing.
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
          exposure: string;
        }>`
          ${runCosts(period)}
          SELECT a.task_id, t.title, a.accepted_at, p.id AS project_id, p.name AS project_name,
                 c.id AS company_id, c.name AS company_name,
                 count(rc.id)::int AS runs,
                 count(rc.id) FILTER (WHERE rc.accounted)::int AS priced,
                 coalesce(sum(rc.known), 0)::text AS cost,
                 coalesce(sum(rc.exposure), 0)::text AS exposure
            FROM a
            JOIN tasks t ON t.id = a.task_id
            JOIN projects p ON p.id = t.project_id
            JOIN companies c ON c.id = p.company_id
            LEFT JOIN rc ON rc.task_id = a.task_id
           GROUP BY a.task_id, t.title, a.accepted_at, p.id, p.name, c.id, c.name
           ORDER BY c.name, p.name, p.id, a.accepted_at DESC, a.task_id`.execute(trx)
      ).rows;
      const empty = () => ({
        accepted: 0,
        fullyPriced: 0,
        withoutRuns: 0,
        knownCostMicros: 0,
        runsWithoutCost: 0,
        unresolvedExposureMicros: 0,
        pricedCost: 0,
      });
      type Acc = ReturnType<typeof empty>;
      const fold = (a: Acc, r: (typeof rows)[number]) => {
        const cost = Number(r.cost);
        const full = r.runs > 0 && r.priced === r.runs;
        a.accepted += 1;
        a.knownCostMicros += cost;
        a.runsWithoutCost += r.runs - r.priced;
        a.unresolvedExposureMicros += Number(r.exposure);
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
        const taskIds = listed.map((r) => r.task_id);
        const attempts = taskIds.length
          ? await sql<{
              id: string;
              task_id: string;
              state: string;
              created_at: Date;
              source: 'ledger' | 'run_summary' | 'partial';
              known: string | null;
              accounted: boolean;
              unresolved: number;
              exposure: string;
              unbounded: boolean;
              months: string[];
            }>`
              ${runCosts(period, taskIds)}
              SELECT rc.id, rc.task_id, rc.state, rc.created_at, rc.source, rc.known::text AS known,
                     rc.accounted, rc.unresolved, rc.exposure::text AS exposure, rc.unbounded,
                     rc.months
                FROM rc
               ORDER BY rc.created_at, rc.id`.execute(trx)
          : { rows: [] };
        const runIds = attempts.rows.map((a) => a.id);
        const corrections = runIds.length
          ? await sql<{
              run_id: string;
              reservation_id: string;
              month: string;
              reserved: string;
              settled: string;
              created_at: Date;
            }>`
              SELECT x.run_id, c.reservation_id, to_char(c.month, 'YYYY-MM') AS month,
                     c.reserved_micros::text AS reserved, c.settled_micros::text AS settled,
                     c.created_at
                FROM model_spend_reconciliations c
                JOIN model_spend_reservations x
                  ON x.tenant_id = c.tenant_id AND x.id = c.reservation_id
               WHERE x.run_kind = 'task_run' AND x.run_id IN (${sql.join(runIds)})
               ORDER BY c.created_at, c.id`.execute(trx)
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
            unresolvedExposureMicros: Number(t.exposure),
            attempts: attempts.rows
              .filter((a) => a.task_id === t.task_id)
              .map((a) => ({
                id: a.id,
                state: a.state,
                createdAt: iso(new Date(a.created_at)),
                costSource: a.source,
                costMicros: micros(a.known),
                accounted: a.accounted,
                unresolvedCalls: a.unresolved,
                exposureMicros: Number(a.exposure),
                exposureUnbounded: a.unbounded,
                ledgerMonths: a.months,
                corrections: corrections.rows
                  .filter((c) => c.run_id === a.id)
                  .map((c) => ({
                    reservationId: c.reservation_id,
                    month: c.month,
                    reservedMicros: Number(c.reserved),
                    settledMicros: Number(c.settled),
                    reconciledAt: iso(new Date(c.created_at)),
                  })),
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
        .forUpdate()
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
    const workers = await this.ledgerWorkers.state();
    return withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select(['id', 'company_id'])
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      return this.limitView(trx, project.id, project.company_id, workers);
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
    const workers = await this.ledgerWorkers.state();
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
      const view = await this.limitView(trx, projectId, project.company_id, workers);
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

  /**
   * Outstanding holds of a project across UTC months (ADR-0090): unresolved positive holds (held
   * or ambiguous, reserved above zero), oldest first by a stable `(created_at, id)` keyset,
   * optionally of one month or state. Each names its original accounting month; the page carries
   * the balance of each listed month and of the current month separately. Reads only.
   */
  async outstandingHolds(
    scope: TenantScope,
    projectId: string,
    cursors: CursorCodec,
    q: z.infer<typeof OutstandingHoldsQuery>,
  ): Promise<z.infer<typeof OutstandingHoldPage>> {
    const listScope = `spend-holds:${scope.tenantId}:${projectId}:${q.month ?? '*'}:${q.state ?? '*'}`;
    const after = q.cursor ? cursors.decode(listScope, q.cursor) : undefined;
    return withTenantTx(this.db, scope, async (trx) => {
      const project = await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', projectId)
        .executeTakeFirst();
      if (!project) throw notFound();
      const current = await currentMonth(trx);
      const rows = (
        await sql<HoldRow & { month: string; cursor_ts: string }>`
          SELECT x.id, x.state, x.reserved_micros::text AS reserved, x.route, x.created_at,
                 x.created_at::text AS cursor_ts, to_char(x.month, 'YYYY-MM') AS month, x.note,
                 x.provider_response_id, x.run_kind, x.agent_run_id, r.task_id,
                 t.title AS task_title, x.plan_draft_id, d.objective_id, d.objective_title
            FROM model_spend_reservations x
            LEFT JOIN agent_runs r ON r.tenant_id = x.tenant_id AND r.id = x.agent_run_id
            LEFT JOIN tasks t ON t.tenant_id = r.tenant_id AND t.id = r.task_id
            LEFT JOIN plan_drafts d ON d.tenant_id = x.tenant_id AND d.id = x.plan_draft_id
           WHERE x.project_id = ${projectId}
             AND x.state IN ('held','ambiguous') AND x.reserved_micros > 0
             ${q.month ? sql`AND x.month = ${`${q.month}-01`}::date` : sql``}
             ${q.state ? sql`AND x.state = ${q.state}` : sql``}
             ${after ? sql`AND (x.created_at, x.id) > (${after.ts}::timestamptz, ${after.id}::uuid)` : sql``}
           ORDER BY x.created_at, x.id
           LIMIT ${q.limit + 1}`.execute(trx)
      ).rows;
      const page = rows.slice(0, q.limit);
      const last = page.at(-1);
      const months = [...new Set([current, ...page.map((r) => r.month)])].sort();
      const heads = await sql<{ m: string; s: string; h: string }>`
        SELECT to_char(month, 'YYYY-MM') AS m, settled_micros::text AS s, held_micros::text AS h
          FROM project_spend_months
         WHERE project_id = ${projectId}
           AND month IN (${sql.join(months.map((m) => sql`${`${m}-01`}::date`))})`.execute(trx);
      const head = new Map(heads.rows.map((r) => [r.m, r]));
      return {
        items: page.flatMap((h) => {
          const source = holdSource(h);
          if (!source) return [];
          const receipt =
            h.state === 'held'
              ? ('call_in_progress' as const)
              : !parseOpenAICompatibleRoute(h.route)
                ? ('unsupported_route' as const)
                : !h.provider_response_id
                  ? ('no_provider_response' as const)
                  : ('available' as const);
          return [
            {
              reservationId: h.id,
              state: h.state,
              reservedMicros: Number(h.reserved),
              route: h.route,
              createdAt: iso(new Date(h.created_at)),
              note: h.note,
              providerResponseId: h.provider_response_id,
              source,
              month: h.month,
              receipt,
            },
          ];
        }),
        nextCursor:
          rows.length > q.limit && last
            ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
            : null,
        currentMonth: current,
        balances: months.map((m) => ({
          month: m,
          settledMicros: Number(head.get(m)?.s ?? 0),
          heldMicros: Number(head.get(m)?.h ?? 0),
          current: m === current,
        })),
      };
    });
  }

  private async limitView(
    trx: Transaction<Schema>,
    projectId: string,
    companyId: string,
    workers: LedgerWorkerState,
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
    const holds = await sql<HoldRow>`
      SELECT x.id, x.state, x.reserved_micros::text AS reserved, x.route, x.created_at, x.note,
             x.provider_response_id, x.run_kind, x.agent_run_id, r.task_id, t.title AS task_title, x.plan_draft_id,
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
    const enforced = effectiveMonth !== null && effectiveMonth <= month;
    // ADR-0081: declared active only once nothing can still send a request outside the ledger.
    const unfenced =
      limitMicros === null ? { items: [], total: 0 } : await unfencedWork(trx, projectId);
    const active = enforced && unfenced.total === 0;
    const waiting = await waitingLedgerWork(trx, projectId);
    let deferral: z.infer<typeof ProjectSpendLimit>['deferral'] = null;
    if (enforced && !active) {
      deferral = {
        code: 'spend_work_unfenced',
        message: `This limit is enforced on every paid call reserved in the spend ledger, but it is not active yet: ${unfencedWords(unfenced.total)} can still send model requests outside the ledger. It becomes active when that work finishes or is cancelled.`,
      };
    } else if (limitMicros !== null && !enforced && limit?.effective) {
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
      enforcedThisMonth: enforced,
      deferral,
      unfencedWork: unfenced.items,
      unfencedWorkTotal: unfenced.total,
      ledgerWorkers: { state: workers, ...waiting },
      version: limit?.version ?? 0,
      month,
      settledMicros: head.settled,
      heldMicros: head.held,
      availableMicros:
        enforced && limitMicros !== null
          ? Math.max(0, limitMicros - head.settled - head.held)
          : null,
      holds: holds.rows.flatMap((h) => {
        const source = holdSource(h);
        return source
          ? [
              {
                reservationId: h.id,
                state: h.state,
                reservedMicros: Number(h.reserved),
                route: h.route,
                createdAt: iso(new Date(h.created_at)),
                note: h.note,
                providerResponseId: h.provider_response_id,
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
 * What keeps this UTC month's spend from being fully known (ADR-0069, ADR-0081): runs and
 * planning runs on the base task queue (`legacy` route: everything from before the ledger, and
 * anything an older API process started) that could have spent in the month, since a worker
 * from before the ledger may have executed them; paid calls of the month whose cost is unknown
 * (ambiguous holds, or paid calls in flight without a bound); and paid private-pool jobs that can
 * still send a request. Empty when the ledger accounts for every call of the month.
 */
export async function unresolvedHistory(
  trx: Transaction<Schema>,
  projectId: string,
  month: string,
): Promise<string[]> {
  const start = `${month}-01`;
  const r = await sql<{ runs: number; plans: number; uncertain: number; pool: number }>`
    SELECT
      (SELECT count(*)::int FROM agent_runs a
        WHERE a.project_id = ${projectId} AND a.execution_route = 'legacy'
          AND (a.ended_at IS NULL OR a.ended_at >= ${start}::date::timestamp AT TIME ZONE 'UTC')) AS runs,
      (SELECT count(*)::int FROM plan_drafts d
        WHERE d.project_id = ${projectId} AND d.status <> 'draft' AND d.execution_route = 'legacy'
          AND (d.generated_at IS NULL OR d.generated_at >= ${start}::date::timestamp AT TIME ZONE 'UTC')) AS plans,
      (SELECT count(*)::int FROM model_spend_reservations x
        WHERE x.project_id = ${projectId} AND x.month = ${start}::date
          AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)
          AND (x.state = 'ambiguous' OR (x.state = 'held' AND x.prompt_token_bound IS NULL))) AS uncertain,
      (SELECT count(*)::int FROM pool_jobs j JOIN agent_runs a ON a.tenant_id = j.tenant_id AND a.id = j.run_id
        WHERE a.project_id = ${projectId} AND ${openPaidPoolJob}) AS pool`.execute(trx);
  const row = r.rows[0] ?? { runs: 0, plans: 0, uncertain: 0, pool: 0 };
  const out: string[] = [];
  const n = (k: number, one: string, many: string) => (k === 1 ? one : `${k} ${many}`);
  if (row.runs)
    out.push(
      `${n(row.runs, '1 run', 'runs')} started outside the spend ledger (before it, or by an older version)`,
    );
  if (row.plans)
    out.push(
      `${n(row.plans, '1 planning run', 'planning runs')} started outside the spend ledger (before it, or by an older version)`,
    );
  if (row.uncertain)
    out.push(
      `${n(row.uncertain, '1 paid call', 'paid calls')} whose cost is unknown (it may have been billed)`,
    );
  if (row.pool)
    out.push(
      `${n(row.pool, '1 paid private-pool job', 'paid private-pool jobs')} that can still send a request`,
    );
  return out;
}

/**
 * A paid private-pool model job that can still send a request (ADR-0081): queued or leased, or
 * expired or cancelled within the last 10 minutes after being leased (the pool may still be running
 * it). Paid: its run reserved a priced private-pool call, or the run is outside the ledger.
 */
const openPaidPoolJob = sql<boolean>`j.kind = 'model_step'
  AND (j.status IN ('queued','leased')
       OR (j.status IN ('expired','cancelled') AND j.attempts > 0
           AND j.finished_at > now() - interval '10 minutes'))
  AND (a.execution_route = 'legacy'
       OR EXISTS (SELECT 1 FROM model_spend_reservations x
                   WHERE x.tenant_id = a.tenant_id AND x.agent_run_id = a.id AND x.private_pool
                     AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)))`;

const UNFENCED_LIST = 50;
type Unfenced = z.infer<typeof ProjectSpendLimit>['unfencedWork'][number];

/** Work that can still send a model request outside the spend ledger, oldest first (ADR-0081). */
export async function unfencedWork(
  trx: Transaction<Schema>,
  projectId: string,
): Promise<{ items: Unfenced[]; total: number }> {
  const r = await sql<{
    kind: 'task_run' | 'planning_run' | 'pool_job';
    id: string;
    /** The run (the planning run's id for a draft). */
    run_id: string;
    /** The task, or the draft's objective. */
    task_id: string;
    title: string | null;
    status: string;
    created_at: Date;
    total: number;
  }>`
    WITH w AS (
      SELECT 'task_run' AS kind, a.id, a.id AS run_id, a.task_id, t.title, a.state AS status, a.created_at
        FROM agent_runs a JOIN tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
       WHERE a.project_id = ${projectId} AND a.execution_route = 'legacy'
         AND a.state IN ('queued','running')
      UNION ALL
      SELECT 'planning_run', d.id, d.planning_run_id, d.objective_id, d.objective_title, d.status, d.created_at
        FROM plan_drafts d
       WHERE d.project_id = ${projectId} AND d.execution_route = 'legacy' AND d.status = 'generating'
      UNION ALL
      SELECT 'pool_job', j.id, a.id, a.task_id, t.title, j.status, j.created_at
        FROM pool_jobs j
        JOIN agent_runs a ON a.tenant_id = j.tenant_id AND a.id = j.run_id
        JOIN tasks t ON t.tenant_id = a.tenant_id AND t.id = a.task_id
       WHERE a.project_id = ${projectId} AND ${openPaidPoolJob}
    )
    SELECT w.*, count(*) OVER ()::int AS total FROM w
     ORDER BY w.created_at, w.id
     LIMIT ${UNFENCED_LIST}`.execute(trx);
  const items = r.rows.map((x): Unfenced => {
    const createdAt = iso(new Date(x.created_at));
    if (x.kind === 'planning_run')
      return {
        kind: 'planning_run',
        draftId: x.id,
        objectiveId: x.task_id,
        objectiveTitle: x.title ?? '',
        createdAt,
      };
    if (x.kind === 'pool_job')
      return {
        kind: 'pool_job',
        jobId: x.id,
        runId: x.run_id,
        taskId: x.task_id,
        taskTitle: x.title ?? '',
        status: x.status as 'queued' | 'leased' | 'expired' | 'cancelled',
        createdAt,
      };
    return {
      kind: 'task_run',
      runId: x.id,
      taskId: x.task_id,
      taskTitle: x.title ?? '',
      state: x.status as 'queued' | 'running',
      createdAt,
    };
  });
  return { items, total: r.rows[0]?.total ?? 0 };
}

const unfencedWords = (n: number) =>
  n === 1
    ? '1 run, planning run or private-pool job'
    : `${n} runs, planning runs or private-pool jobs`;

/** This project's ledger-route work not yet taken by a worker, or still generating. */
async function waitingLedgerWork(trx: Transaction<Schema>, projectId: string) {
  const r = await sql<{ runs: number; plans: number }>`
    SELECT
      (SELECT count(*)::int FROM agent_runs a
        WHERE a.project_id = ${projectId} AND a.execution_route = 'ledger' AND a.state = 'queued') AS runs,
      (SELECT count(*)::int FROM plan_drafts d
        WHERE d.project_id = ${projectId} AND d.execution_route = 'ledger' AND d.status = 'generating') AS plans`.execute(
    trx,
  );
  return { waitingTaskRuns: r.rows[0]?.runs ?? 0, waitingPlanningRuns: r.rows[0]?.plans ?? 0 };
}

/** A paid call whose charge is not yet known: still held, or possibly billed (ambiguous). */
const unresolvedCall = sql<boolean>`x.state IN ('held','ambiguous')
  AND (x.prompt_per_1k_micros > 0 OR x.completion_per_1k_micros > 0)`;

/**
 * CTEs for cost per accepted task (ADR-0090): `a` the tasks accepted in the period (accepted is
 * terminal, so one acceptance; max() guards against a re-entry), and `rc` every run created up to
 * acceptance with where its charge comes from:
 *   ledger       the run went to the spend ledger (execution_route = 'ledger'), which reserves
 *                every physical call: known = Σ settled calls; accounted once the run ended and
 *                no paid call is held or ambiguous;
 *   run_summary  a run from before the ledger with no reserved call: its recorded cost figure;
 *   partial      a run outside the ledger with some reserved calls: neither figure is complete,
 *                and the run summary may already include the same calls' charges, so they are
 *                not added: known = the larger of the two lower bounds; never accounted.
 * With `taskIds`, only those tasks' runs.
 */
function runCosts(period: { start: Date; end: Date }, taskIds?: string[]) {
  return sql`
    WITH a AS (
      SELECT x.task_id, max(x.created_at) AS accepted_at
        FROM task_transitions x JOIN tasks t ON t.id = x.task_id
       WHERE x.to_state = 'accepted' AND t.state = 'accepted'
       GROUP BY x.task_id
      HAVING max(x.created_at) >= ${period.start} AND max(x.created_at) < ${period.end}),
    ra AS (
      SELECT r.id, r.task_id, r.state, r.created_at, r.execution_route,
             CASE WHEN jsonb_typeof(r.usage->'costMicros') = 'number'
                  THEN (r.usage->>'costMicros')::numeric END AS summary
        FROM agent_runs r JOIN a ON a.task_id = r.task_id
       WHERE r.created_at <= a.accepted_at
         ${taskIds ? sql`AND r.task_id IN (${sql.join(taskIds)})` : sql``}),
    l AS (
      SELECT x.run_id, count(*)::int AS calls,
             coalesce(sum(x.settled_micros) FILTER (WHERE x.state = 'settled'), 0)::numeric AS settled,
             count(*) FILTER (WHERE ${unresolvedCall})::int AS unresolved,
             coalesce(sum(x.reserved_micros) FILTER (WHERE ${unresolvedCall}), 0)::numeric AS exposure,
             coalesce(bool_or(${unresolvedCall} AND x.prompt_token_bound IS NULL), false) AS unbounded,
             array_agg(DISTINCT to_char(x.month, 'YYYY-MM') ORDER BY to_char(x.month, 'YYYY-MM')) AS months
        FROM model_spend_reservations x
       WHERE x.run_kind = 'task_run' AND x.run_id IN (SELECT id FROM ra)
       GROUP BY x.run_id),
    rc AS (
      SELECT ra.id, ra.task_id, ra.state, ra.created_at,
             CASE WHEN ra.execution_route = 'ledger' THEN 'ledger'
                  WHEN l.calls IS NOT NULL THEN 'partial' ELSE 'run_summary' END AS source,
             CASE WHEN ra.execution_route = 'ledger' THEN coalesce(l.settled, 0)
                  WHEN l.calls IS NOT NULL THEN greatest(l.settled, coalesce(ra.summary, 0))
                  ELSE ra.summary END AS known,
             CASE WHEN ra.execution_route = 'ledger'
                    THEN ra.state NOT IN ('queued','running') AND coalesce(l.unresolved, 0) = 0
                  WHEN l.calls IS NOT NULL THEN false
                  ELSE ra.summary IS NOT NULL END AS accounted,
             coalesce(l.unresolved, 0) AS unresolved,
             coalesce(l.exposure, 0) AS exposure,
             coalesce(l.unbounded, false) AS unbounded,
             coalesce(l.months, ARRAY[]::text[]) AS months
        FROM ra LEFT JOIN l ON l.run_id = ra.id)`;
}

interface HoldRow {
  id: string;
  state: 'held' | 'ambiguous';
  reserved: string;
  route: string;
  created_at: Date;
  note: string | null;
  provider_response_id: string | null;
  run_kind: 'task_run' | 'planning_run';
  agent_run_id: string | null;
  task_id: string | null;
  task_title: string | null;
  plan_draft_id: string | null;
  objective_id: string | null;
  objective_title: string | null;
}

/** The work behind a hold: a task run or a plan draft's planning run. */
function holdSource(h: HoldRow) {
  return h.run_kind === 'task_run' && h.agent_run_id && h.task_id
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
}
