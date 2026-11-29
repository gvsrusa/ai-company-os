import { sql, type Transaction } from 'kysely';
import { RUN_EVENT_PAGE_MAX } from '@aicos/contracts';
import type { DB as Schema } from '@aicos/database';

/** Where a recorded event sits in the run inspector (ADR-0149 RunEventPlace). */
export interface EventPlace {
  seq: number;
  position: number;
  pageAfter: number;
}

/**
 * ADR-0162: the inspector place of each (run, sequence) asked for, across several runs in one
 * read: the event's 1-based position and the `after` of the fixed-size page (RUN_EVENT_PAGE_MAX
 * from the first event) that holds it, as RunEvidenceService resolves them. Sequences a run
 * never recorded are absent. Keyed `${runId}:${seq}`.
 */
export async function eventPlaces(
  trx: Transaction<Schema>,
  tenantId: string,
  wanted: { runId: string; seq: number }[],
): Promise<Map<string, EventPlace>> {
  const out = new Map<string, EventPlace>();
  const unique = [...new Map(wanted.map((w) => [`${w.runId}:${w.seq}`, w])).values()];
  if (!unique.length) return out;
  const { rows } = await sql<{ run_id: string; seq: number; position: number; page_after: number }>`
    WITH w AS (
      SELECT * FROM unnest(${unique.map((w) => w.runId)}::uuid[], ${unique.map((w) => w.seq)}::int[])
        AS w(run_id, seq)
    ), pos AS (
      SELECT w.run_id, w.seq,
             (SELECT count(*)::int FROM run_events e
               WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = w.run_id AND e.seq <= w.seq)
               AS position
        FROM w
       WHERE EXISTS (SELECT 1 FROM run_events x
                      WHERE x.tenant_id = ${tenantId}::uuid AND x.run_id = w.run_id AND x.seq = w.seq)
    ), start AS (
      SELECT pos.*, ((pos.position - 1) / ${RUN_EVENT_PAGE_MAX}) * ${RUN_EVENT_PAGE_MAX} AS first
        FROM pos
    )
    SELECT start.run_id, start.seq, start.position,
           CASE WHEN start.first = 0 THEN -1
                ELSE (SELECT e.seq FROM run_events e
                       WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = start.run_id
                       ORDER BY e.seq OFFSET start.first - 1 LIMIT 1) END AS page_after
      FROM start`.execute(trx);
  for (const r of rows)
    out.set(`${r.run_id}:${r.seq}`, {
      seq: r.seq,
      position: r.position,
      pageAfter: r.page_after,
    });
  return out;
}
