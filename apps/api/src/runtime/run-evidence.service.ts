import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  RUN_EVENT_PAGE_MAX,
  RUN_EVIDENCE_CITATIONS_MAX,
  RUN_EVIDENCE_REPORTS_MAX,
  type RunEvent,
  type RunEventList,
  type RunEventPlace,
  type RunEvidence,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;

const TERMINAL = ['RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED'] as const;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

interface EventRow {
  seq: number;
  type: string;
  payload: unknown;
  created_at: Date;
}
const toEvent = (e: EventRow): In<typeof RunEvent> => ({
  seq: e.seq,
  type: e.type,
  payload: (e.payload ?? {}) as Record<string, unknown>,
  createdAt: new Date(e.created_at).toISOString(),
});

/**
 * ADR-0149: reads of a run's recorded timeline for the inspector. Every read is a bounded
 * query of stored rows under the reader's tenant (RLS), addressed by the immutable `(run, seq)`
 * identity, and kept to the one run asked for: nothing here calls the worker, Temporal, a model
 * provider or GitHub.
 */
@Injectable()
export class RunEvidenceService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /** One page of events after `after` (sequence gaps tolerated), with where it sits. */
  async events(
    scope: TenantScope,
    runId: string,
    q: { after: number; limit: number },
  ): Promise<In<typeof RunEventList>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.visibleRun(trx, scope, runId);
      const rows = await this.timeline(trx, scope, runId)
        .where('seq', '>', q.after)
        .orderBy('seq')
        .limit(q.limit + 1)
        .execute();
      const page = rows.slice(0, q.limit);
      const position = q.after < 0 ? 0 : await this.countUpTo(trx, scope, runId, q.after);
      let previous: number | null = null;
      if (position > 0) {
        const start = position - q.limit;
        previous = start <= 0 ? -1 : await this.seqAt(trx, scope, runId, start);
      }
      return {
        items: page.map(toEvent),
        position,
        next: page.at(-1)?.seq ?? q.after,
        hasMore: rows.length > q.limit,
        previous,
      };
    });
  }

  /**
   * The run's outcome evidence over its whole timeline, each item with the inspector page that
   * holds it: pre-publication test reports, the first publication conflict, the terminal event,
   * and the refused calls a repeated-refusal failure cites (resolved within this run only; a
   * sequence this run never recorded is reported as not found).
   */
  async evidence(scope: TenantScope, runId: string): Promise<In<typeof RunEvidence>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.visibleRun(trx, scope, runId);
      const stats = await this.timeline(trx, scope, runId)
        .clearSelect()
        .select([sql<number>`count(*)::int`.as('n'), sql<number | null>`max(seq)`.as('last')])
        .executeTakeFirstOrThrow();
      const reports = await this.timeline(trx, scope, runId)
        .where('type', '=', 'SANDBOX_EXECUTED')
        .where(sql<boolean>`payload->>'purpose' = 'pre-publish verification'`)
        .orderBy('seq')
        .limit(RUN_EVIDENCE_REPORTS_MAX)
        .execute();
      const conflict = await this.timeline(trx, scope, runId)
        .where('type', '=', 'PUBLICATION_CONFLICT')
        .orderBy('seq')
        .limit(1)
        .executeTakeFirst();
      const terminal = await this.timeline(trx, scope, runId)
        .where('type', 'in', TERMINAL)
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      const repeated =
        terminal?.type === 'RUN_FAILED'
          ? ((terminal.payload as Record<string, unknown> | null)?.repeatedRefusal as
              { tool?: unknown; code?: unknown; seqs?: unknown } | undefined)
          : undefined;
      const cited = repeated
        ? [
            ...new Set(
              (Array.isArray(repeated.seqs) ? repeated.seqs : []).filter(
                (x): x is number => Number.isInteger(x) && (x as number) >= 0,
              ),
            ),
          ].slice(0, RUN_EVIDENCE_CITATIONS_MAX)
        : [];
      const places = await this.places(trx, scope, runId, [
        ...reports.map((r) => r.seq),
        ...(conflict ? [conflict.seq] : []),
        ...(terminal ? [terminal.seq] : []),
        ...cited,
      ]);
      // Every event read above is this run's own, so it always has a place.
      const cite = (e: EventRow) => ({
        event: toEvent(e),
        place: places.get(e.seq) ?? { seq: e.seq, position: 1, pageAfter: -1 },
      });
      const str = (v: unknown) => (typeof v === 'string' ? v : null);
      return {
        pageSize: RUN_EVENT_PAGE_MAX,
        eventCount: stats.n,
        lastSeq: stats.last,
        testReports: reports.map(cite),
        conflict: conflict ? cite(conflict) : null,
        terminal: terminal ? cite(terminal) : null,
        refusal: repeated
          ? {
              tool: str(repeated.tool),
              code: str(repeated.code),
              cited: cited.map((seq) => ({ seq, place: places.get(seq) ?? null })),
            }
          : null,
      };
    });
  }

  private async visibleRun(trx: Trx, scope: TenantScope, runId: string) {
    const r = await trx
      .selectFrom('agent_runs')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', runId)
      .executeTakeFirst();
    if (!r) throw notFound();
  }

  private timeline(trx: Trx, scope: TenantScope, runId: string) {
    return trx
      .selectFrom('run_events')
      .select(['seq', 'type', 'payload', 'created_at'])
      .where('tenant_id', '=', scope.tenantId)
      .where('run_id', '=', runId);
  }

  private async countUpTo(trx: Trx, scope: TenantScope, runId: string, seq: number) {
    const r = await this.timeline(trx, scope, runId)
      .clearSelect()
      .select(sql<number>`count(*)::int`.as('n'))
      .where('seq', '<=', seq)
      .executeTakeFirstOrThrow();
    return r.n;
  }

  /** The sequence of the event numbered `position` (1-based) in the run's timeline. */
  private async seqAt(trx: Trx, scope: TenantScope, runId: string, position: number) {
    const r = await this.timeline(trx, scope, runId)
      .orderBy('seq')
      .offset(position - 1)
      .limit(1)
      .executeTakeFirst();
    return r?.seq ?? -1;
  }

  /**
   * Where each recorded sequence sits: its position and the `after` of the fixed-size page
   * (RUN_EVENT_PAGE_MAX from the first event) holding it. Sequences this run did not record are
   * absent from the result.
   */
  private async places(
    trx: Trx,
    scope: TenantScope,
    runId: string,
    seqs: number[],
  ): Promise<Map<number, In<typeof RunEventPlace>>> {
    const out = new Map<number, In<typeof RunEventPlace>>();
    const wanted = [...new Set(seqs)];
    if (!wanted.length) return out;
    const { rows } = await sql<{ seq: number; position: number }>`
      SELECT x.seq,
             (SELECT count(*)::int FROM run_events e
               WHERE e.tenant_id = x.tenant_id AND e.run_id = x.run_id AND e.seq <= x.seq) AS position
        FROM run_events x
       WHERE x.tenant_id = ${scope.tenantId}::uuid AND x.run_id = ${runId}::uuid
         AND x.seq = ANY(${wanted}::int[])`.execute(trx);
    const pageAfter = new Map<number, number>();
    for (const r of rows) {
      const start = Math.floor((r.position - 1) / RUN_EVENT_PAGE_MAX) * RUN_EVENT_PAGE_MAX;
      let after = pageAfter.get(start);
      if (after === undefined) {
        after = start === 0 ? -1 : await this.seqAt(trx, scope, runId, start);
        pageAfter.set(start, after);
      }
      out.set(r.seq, { seq: r.seq, position: r.position, pageAfter: after });
    }
    return out;
  }
}
