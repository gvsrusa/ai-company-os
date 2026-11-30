import { sql, type RawBuilder } from 'kysely';
import { TEST_OUTCOMES, type TestOutcome } from '@aicos/domain';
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
  /** ADR-0183: the terminal event's `repeatedRead` object, as recorded (untrusted shape). */
  stop_read: unknown;
  /**
   * ADR-0184: for `repositoryChangeMissing` / `publicationWithheld`, the deciding event's
   * sequence (verified: this run's own event of that type, before the terminal event); else null.
   */
  decided_seq: number | null;
  /** Its payload's `baseSha` and `paths` (an empty change), as recorded (untrusted shape). */
  decided_base: unknown;
  decided_paths: unknown;
  /** Its payload's report `outcome` and `revision` (a withholding), as recorded. */
  decided_outcome: unknown;
  decided_revision: unknown;
}

const TERMINAL = sql.raw(`('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED')`);

/** The cited sequence of a terminal `{ seq }` object, as an int, else NULL (never a cast error). */
const citedSeq = (field: string) =>
  sql.raw(`CASE WHEN te.type = 'RUN_FAILED'
                 AND jsonb_typeof(te.payload->'${field}') = 'object'
                 AND jsonb_typeof(te.payload->'${field}'->'seq') = 'number'
                 AND (te.payload->'${field}'->>'seq') ~ '^[0-9]{1,9}$'
                THEN (te.payload->'${field}'->>'seq')::int END`);

/**
 * ADR-0162: the runs of `from` with the recorded cause of each failed run, classified from its
 * terminal event (the latest, as the inspector reads it) by the fields that event encodes
 * structurally: `repeatedRefusal` (object), `tokenLimit` (number), `jobTooLarge` (object),
 * `incompleteAnswer` (string), and (ADR-0183) `repeatedRead` (object: consecutive reads of one
 * page or an alternating cycle). ADR-0184: `repositoryChangeMissing` / `publicationWithheld`
 * (object `{ seq }`) only when that sequence is this run's own REPOSITORY_CHANGE_MISSING (the
 * decision with no correction offered) or PUBLICATION_WITHHELD before the terminal event; a
 * malformed, missing or other-run citation stays `unavailable`. A failed run whose terminal event
 * is not a failure, records none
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
                WHEN jsonb_typeof(te.payload->'repeatedRead') = 'object' THEN 'repeatedRead'
                WHEN dv.type = 'REPOSITORY_CHANGE_MISSING' THEN 'repositoryChangeMissing'
                WHEN dv.type = 'PUBLICATION_WITHHELD' THEN 'publicationWithheld'
                ELSE 'unavailable' END AS stop_cause,
           dv.seq AS decided_seq,
           CASE WHEN dv.type = 'REPOSITORY_CHANGE_MISSING' THEN dv.payload->'baseSha' END AS decided_base,
           CASE WHEN dv.type = 'REPOSITORY_CHANGE_MISSING' THEN dv.payload->'paths' END AS decided_paths,
           CASE WHEN dv.type = 'PUBLICATION_WITHHELD' THEN dv.payload->'report'->'outcome' END AS decided_outcome,
           CASE WHEN dv.type = 'PUBLICATION_WITHHELD' THEN dv.payload->'revision' END AS decided_revision,
           CASE WHEN te.type = 'RUN_FAILED' THEN te.payload->'repeatedRefusal' END AS stop_refusal,
           CASE WHEN te.type IN ('RUN_FAILED','BUDGET_EXHAUSTED') THEN te.payload->'repeatedRead'
                END AS stop_read
      FROM (${from}) s
      LEFT JOIN LATERAL (
        SELECT e.seq, e.type, e.payload FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = s.id AND s.state = 'failed'
           AND e.type IN ${TERMINAL}
         ORDER BY e.seq DESC LIMIT 1) te ON true
      LEFT JOIN LATERAL (
        SELECT e.seq, e.type, e.payload FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = s.id AND e.seq < te.seq
           AND ((e.seq = ${citedSeq('repositoryChangeMissing')}
                 AND e.type = 'REPOSITORY_CHANGE_MISSING' AND e.payload->>'correction' = 'none')
             OR (e.seq = ${citedSeq('publicationWithheld')} AND e.type = 'PUBLICATION_WITHHELD'))
         ORDER BY e.seq DESC LIMIT 1) dv ON true`;
}

const SEQ_MAX = 2_147_483_647; // run_events.seq is an int

/**
 * Distinct event sequences of an untrusted `seqs` (integers in the column's range; anything
 * else is dropped), in recorded order, at most `max`.
 */
function seqsOf(v: unknown, max: number): number[] {
  return [
    ...new Set(
      (Array.isArray(v) ? v : []).filter(
        (x): x is number => Number.isInteger(x) && (x as number) >= 0 && (x as number) <= SEQ_MAX,
      ),
    ),
  ].slice(0, max);
}

/**
 * The finder's `stoppedBecause` of one row (null when it has no cause), and the cited sequences
 * (refused calls or repeated reads: at most `max` each, distinct, in recorded order) whose places
 * it needs.
 */
export function stopOf(
  r: RunStopFields,
  places: Map<string, EventPlace>,
  max: number,
): { stop: SearchRunStop | null; citedSeqs: number[] } {
  const obj = (v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? (v as { tool?: unknown; code?: unknown; path?: unknown; seqs?: unknown })
      : null;
  const o = r.stop_cause === 'repeatedRefusal' ? obj(r.stop_refusal) : null;
  const rd = r.stop_cause === 'repeatedRead' ? obj(r.stop_read) : null;
  const refusalSeqs = o ? seqsOf(o.seqs, max) : [];
  const readSeqs = rd ? seqsOf(rd.seqs, max) : [];
  const decided =
    (r.stop_cause === 'repositoryChangeMissing' || r.stop_cause === 'publicationWithheld') &&
    r.decided_seq !== null
      ? r.decided_seq
      : null;
  const citedSeqs = [...refusalSeqs, ...readSeqs, ...(decided === null ? [] : [decided])];
  if (r.stop_cause === null) return { stop: null, citedSeqs };
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  const cite = (seq: number) => ({ seq, place: places.get(`${r.id}:${seq}`) ?? null });
  return {
    citedSeqs,
    stop: {
      cause: r.stop_cause,
      terminal: r.stop_seq === null ? null : (places.get(`${r.id}:${r.stop_seq}`) ?? null),
      refusal: o ? { tool: text(o.tool), code: text(o.code), cited: refusalSeqs.map(cite) } : null,
      read: rd ? { path: text(rd.path)?.slice(0, 1024) ?? null, cited: readSeqs.map(cite) } : null,
      ...(decided === null
        ? {}
        : {
            publication: {
              decided: cite(decided),
              baseSha:
                r.stop_cause === 'repositoryChangeMissing'
                  ? (text(r.decided_base)?.slice(0, 64) ?? null)
                  : null,
              paths:
                r.stop_cause === 'repositoryChangeMissing' &&
                Number.isInteger(r.decided_paths) &&
                (r.decided_paths as number) >= 0 &&
                (r.decided_paths as number) <= SEQ_MAX
                  ? (r.decided_paths as number)
                  : null,
              testResult:
                r.stop_cause === 'publicationWithheld' &&
                (TEST_OUTCOMES as readonly unknown[]).includes(r.decided_outcome)
                  ? (r.decided_outcome as TestOutcome)
                  : null,
              revision:
                r.stop_cause === 'publicationWithheld'
                  ? (text(r.decided_revision)?.slice(0, 200) ?? null)
                  : null,
            },
          }),
    },
  };
}
