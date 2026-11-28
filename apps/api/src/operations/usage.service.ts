import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { MonthlyUsage, ProjectSpendTarget, SpendTargetUpdate } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';

const iso = (d: Date) => d.toISOString();
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const micros = (v: string | number | null) => (v === null ? null : Number(v));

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
 * Targets never block or slow a run.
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
      const rows = await trx
        .selectFrom('projects as p')
        .innerJoin('companies as c', 'c.id', 'p.company_id')
        .leftJoin(runs, 'u.project_id', 'p.id')
        .leftJoin('project_spend_targets as s', 's.project_id', 'p.id')
        .select([
          'p.id',
          'p.name',
          'p.company_id',
          'c.name as company_name',
          'u.runs',
          'u.cost',
          'u.no_cost',
          's.monthly_target_micros',
          's.version',
        ])
        // Archived projects show only when they spent in the month or still carry a target.
        .where((eb) =>
          eb.or([
            eb('p.status', '!=', 'archived'),
            eb('u.runs', '>', 0),
            eb('s.monthly_target_micros', 'is not', null),
          ]),
        )
        .orderBy('c.name')
        .orderBy('p.name')
        .orderBy('p.id')
        .execute();
      const items = rows.map((r) => ({
        companyId: r.company_id,
        companyName: r.company_name,
        projectId: r.id,
        projectName: r.name,
        runs: r.runs ?? 0,
        costMicros: Number(r.cost ?? 0),
        runsWithoutCost: r.no_cost ?? 0,
        monthlyTargetMicros: micros(r.monthly_target_micros),
        targetVersion: r.version ?? 0,
      }));
      return {
        month: period.month,
        periodStart: iso(period.start),
        periodEnd: iso(period.end),
        inProgress: period.inProgress,
        items,
        totals: {
          runs: items.reduce((n, i) => n + i.runs, 0),
          costMicros: items.reduce((n, i) => n + i.costMicros, 0),
          runsWithoutCost: items.reduce((n, i) => n + i.runsWithoutCost, 0),
        },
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
}
