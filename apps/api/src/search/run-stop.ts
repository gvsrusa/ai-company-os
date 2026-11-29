import { sql, type RawBuilder } from 'kysely';
import type { RunStopCause, SearchRunStop } from '@aicos/contracts';
import type { EventPlace } from '../runtime/event-places.js';

/** ADR-0162: what the run finder reads of a failed run's terminal event. */
export interface RunStopFields {
  id: string;
  /** The terminal event's sequence; null when the run is not failed or recorded none. */
  stop_seq: number | null;
  /** The recorded cause of a failed run; null for any other state. */
  stop_cause: RunStopCause | null;
  /** The terminal event's `repeatedRefusal` object, as recorded (untrusted shape). */
  stop_refusal: unknown;
}

const TERMINAL = sql.raw(`('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED')`);

/**
 * ADR-0162: the runs of `from` with the recorded cause of each failed run, classified from its
 * terminal event (the latest, as the inspector reads it) by the fields that event encodes
 * structurally: `repeatedRefusal` (object), `tokenLimit` (number), `jobTooLarge` (object),
 * `incompleteAnswer` (string). A failed run whose terminal event is not a failure, records none
 * of them, or is missing is `unavailable`. Runs in any other state have no cause: a cancelled
 * run's earlier tool failures never classify it. Only structured fields are read.
 */
export function runStopFrom<R>(
  tenantId: string,
  from: RawBuilder<R>,
): RawBuilder<R & RunStopFields> {
  return sql<R & RunStopFields>`
    SELECT s.*, te.seq AS stop_seq,
           CASE WHEN s.state <> 'failed' THEN NULL
                WHEN te.type IS NULL OR te.type NOT IN ('RUN_FAILED','BUDGET_EXHAUSTED') THEN 'unavailable'
                WHEN jsonb_typeof(te.payload->'repeatedRefusal') = 'object' THEN 'repeatedRefusal'
                WHEN jsonb_typeof(te.payload->'tokenLimit') = 'number' THEN 'tokenLimit'
                WHEN jsonb_typeof(te.payload->'jobTooLarge') = 'object' THEN 'jobTooLarge'
                WHEN jsonb_typeof(te.payload->'incompleteAnswer') = 'string' THEN 'incompleteAnswer'
                ELSE 'unavailable' END AS stop_cause,
           CASE WHEN te.type = 'RUN_FAILED' THEN te.payload->'repeatedRefusal' END AS stop_refusal
      FROM (${from}) s
      LEFT JOIN LATERAL (
        SELECT e.seq, e.type, e.payload FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = s.id AND s.state = 'failed'
           AND e.type IN ${TERMINAL}
         ORDER BY e.seq DESC LIMIT 1) te ON true`;
}

/**
 * The finder's `stoppedBecause` of one row (null when it has no cause), and the cited refused
 * call sequences (at most `max`, distinct, in recorded order) whose places it needs.
 */
export function stopOf(
  r: RunStopFields,
  places: Map<string, EventPlace>,
  max: number,
): { stop: SearchRunStop | null; citedSeqs: number[] } {
  const o = (r.stop_cause === 'repeatedRefusal' ? r.stop_refusal : null) as {
    tool?: unknown;
    code?: unknown;
    seqs?: unknown;
  } | null;
  const citedSeqs = o
    ? [
        ...new Set(
          (Array.isArray(o.seqs) ? o.seqs : []).filter(
            (x): x is number => Number.isInteger(x) && (x as number) >= 0,
          ),
        ),
      ].slice(0, max)
    : [];
  if (r.stop_cause === null) return { stop: null, citedSeqs };
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return {
    citedSeqs,
    stop: {
      cause: r.stop_cause,
      terminal: r.stop_seq === null ? null : (places.get(`${r.id}:${r.stop_seq}`) ?? null),
      refusal: o
        ? {
            tool: text(o.tool),
            code: text(o.code),
            cited: citedSeqs.map((seq) => ({ seq, place: places.get(`${r.id}:${seq}`) ?? null })),
          }
        : null,
    },
  };
}
