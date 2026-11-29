import { sql, type RawBuilder } from 'kysely';
import { TEST_OUTCOMES } from '@aicos/domain';
import type { RunTestResult, SearchRunTest } from '@aicos/contracts';
import type { EventPlace } from '../runtime/event-places.js';

/** ADR-0168: what the run finder reads of a run's final pre-publication verification. */
export interface RunTestFields {
  id: string;
  /** The verification event's sequence; null when the run recorded none. */
  test_seq: number | null;
  /** Its structured outcome, or `none` without a recorded verification. */
  test_result: RunTestResult;
  /** The tested workspace revision as recorded (a string), else null. */
  test_revision: string | null;
}

const OUTCOMES = sql.join(TEST_OUTCOMES.map((o) => sql.lit(o)));

/**
 * ADR-0168: the runs of `from` with their final pre-publication test result: the latest
 * `SANDBOX_EXECUTED` event whose purpose is the pre-publication verification, by event sequence
 * (never by time, so equal timestamps cannot reorder a repair's re-check before its first check),
 * and its report's structured `outcome`. A report whose outcome is not one the platform records
 * reads `unreadable_report`; a run with no such event reads `none`. Ordinary `run_tests` calls
 * record other events and never count. Independent of the run's state; only structured fields
 * are read (no log, output or workspace contents).
 */
export function runTestFrom<R>(
  tenantId: string,
  from: RawBuilder<R>,
): RawBuilder<R & RunTestFields> {
  return sql<R & RunTestFields>`
    SELECT s.*, tv.seq AS test_seq,
           CASE WHEN tv.seq IS NULL THEN 'none'
                WHEN tv.payload->'report'->>'outcome' IN (${OUTCOMES}) THEN tv.payload->'report'->>'outcome'
                ELSE 'unreadable_report' END AS test_result,
           CASE WHEN jsonb_typeof(tv.payload->'revision') = 'string'
                THEN tv.payload->>'revision' END AS test_revision
      FROM (${from}) s
      LEFT JOIN LATERAL (
        SELECT e.seq, e.payload FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = s.id
           AND e.type = 'SANDBOX_EXECUTED'
           AND e.payload->>'purpose' = 'pre-publish verification'
         ORDER BY e.seq DESC LIMIT 1) tv ON true`;
}

/** The finder's `finalTest` of one row, with the inspector place of its report event. */
export function finalTestOf(r: RunTestFields, places: Map<string, EventPlace>): SearchRunTest {
  return {
    result: r.test_result,
    report: r.test_seq === null ? null : (places.get(`${r.id}:${r.test_seq}`) ?? null),
    revision: r.test_revision,
  };
}
