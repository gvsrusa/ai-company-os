import { createHash } from 'node:crypto';
import { sql, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { ReviewedKnowledge } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import type { DB as Schema, KnowledgeStatus } from '@aicos/database';

type Trx = Transaction<Schema>;

/** Lineage lock rounds before giving up on a lineage that keeps growing under us. */
const LOCK_ROUNDS = 8;

/**
 * ADR-0186: the canonical identity of one visible corrected version a run received: the version,
 * and the correction a decision would bind to (ADR-0176): the lineage head and whether it is
 * invalidated, or the version's own invalidation.
 */
function identity(r: {
  start_id: string;
  status: KnowledgeStatus;
  head_id: string;
  head_status: KnowledgeStatus;
}): string | null {
  if (r.status === 'invalidated') return `${r.start_id}:invalidated`;
  if (r.status !== 'superseded') return null;
  return `${r.start_id}:superseded:${r.head_id}:${r.head_status === 'invalidated' ? 1 : 0}`;
}

/** ADR-0186: the opaque key of one identity (`KnowledgeCorrectionKey`). */
export function correctionKey(identity: string): string {
  return createHash('sha256')
    .update(`aicos.run-knowledge-correction.v1:${identity}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * ADR-0186: every corrected version the run's committed receipts show it was given, as the
 * reader (RLS) may see it: the version and every successor up to the head readable (a restricted
 * version or successor hides the whole lineage, so it adds nothing and changes nothing), and the
 * version superseded or invalidated. Not paged: the keys cover versions a list leaves out.
 *
 * With `lock`, every received version and every step of its lineage is held `FOR SHARE` and the
 * set is read again under the locks, until no new step appears. A supersession or invalidation of
 * any of them (each updates that row) then either committed before (and is seen here) or waits
 * for this transaction; and since a correction takes its time only after its row lock
 * (ADR-0186, knowledge.service), it is timed after this acceptance and the retrospective queue
 * (ADR-0181) catches it.
 */
export async function runCorrections(
  trx: Trx,
  tenantId: string,
  runId: string,
  lock: boolean,
): Promise<string[]> {
  const t = tenantId;
  const read = async () => {
    const { rows } = await sql<{
      start_id: string;
      ids: string[];
      status: KnowledgeStatus;
      visible: boolean;
      head_id: string;
      head_status: KnowledgeStatus;
    }>`
      WITH RECURSIVE rec AS (
        SELECT DISTINCT r.knowledge_item_id AS id FROM knowledge_receipts r
         WHERE r.tenant_id = ${t}::uuid AND r.run_id = ${runId}::uuid
      ),
      chain AS (
        SELECT rec.id AS start_id, k.id AS cur_id, k.status, k.superseded_by AS next_id, 0 AS depth
          FROM rec JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = rec.id
        UNION ALL
        SELECT c.start_id, k.id, k.status, k.superseded_by, c.depth + 1
          FROM chain c
          JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = c.next_id
         WHERE c.depth < 10000
      )
      SELECT start_id,
             array_agg(cur_id ORDER BY depth)::text[] AS ids,
             (array_agg(status ORDER BY depth))[1] AS status,
             bool_or(next_id IS NULL) AS visible,
             (array_agg(cur_id ORDER BY depth DESC))[1] AS head_id,
             (array_agg(status ORDER BY depth DESC))[1] AS head_status
        FROM chain
       GROUP BY start_id`.execute(trx);
    return rows;
  };
  let rows = await read();
  if (lock) {
    const held = new Set<string>();
    for (let round = 0; ; round += 1) {
      const fresh = [...new Set(rows.flatMap((r) => r.ids))].filter((id) => !held.has(id));
      if (fresh.length === 0) break;
      if (round >= LOCK_ROUNDS)
        throw new DomainError(
          'review_knowledge_changed',
          'Knowledge this run received is being corrected right now. Try accepting again.',
        );
      await trx
        .selectFrom('knowledge_items')
        .select('id')
        .where('tenant_id', '=', t)
        .where('id', 'in', fresh)
        .forShare()
        .execute();
      for (const id of fresh) held.add(id);
      rows = await read();
    }
  }
  const identities = rows.flatMap((r) => {
    const id = r.visible ? identity(r) : null;
    return id ? [id] : [];
  });
  return [...new Set(identities.map(correctionKey))].sort();
}

/**
 * ADR-0186: an acceptance that names the corrected knowledge it saw is refused before anything is
 * written when that set changed. `run`: every key of the reviewed run's set, recomputed under
 * lock, must be one the form showed (a version that left the reader's view, say behind a
 * restricted successor, is no conflict and so reveals nothing); `no_run`: only with no reviewed
 * run. Any other combination, or the field on anything but an acceptance, is 400 naming it.
 *
 * ADR-0190: an acceptance that names a reviewed run but omits the field (an older client) is
 * treated as having acknowledged no correction: the run's visible set is computed under the same
 * locks and, when it is not empty, the acceptance is refused with the same 409 and refresh path.
 * A clean run (or one whose corrections the reader cannot see) proceeds as before; so does an
 * acceptance that names no run.
 */
export async function assertReviewedKnowledge(
  trx: Trx,
  tenantId: string,
  accept: boolean,
  reviewedRunId: string | null,
  reviewed: z.output<typeof ReviewedKnowledge> | undefined,
): Promise<void> {
  if (!reviewed) {
    if (!accept || !reviewedRunId) return;
    const corrected = await runCorrections(trx, tenantId, reviewedRunId, true);
    if (corrected.length)
      throw new DomainError(
        'review_knowledge_changed',
        `Knowledge this run received has been corrected (${
          corrected.length === 1 ? 'one version' : `${corrected.length} versions`
        }), and this acceptance does not say the corrections were reviewed. Nothing was accepted. Check the run’s corrected knowledge, then accept again.`,
        {
          errors: [
            {
              path: 'reviewedKnowledge',
              message: 'The reviewed run’s knowledge was corrected; confirm what you reviewed.',
            },
          ],
        },
      );
    return;
  }
  const invalid = (path: string, message: string, detail: string) =>
    new DomainError('validation_failed', detail, { errors: [{ path, message }] });
  if (!accept)
    throw invalid(
      'reviewedKnowledge',
      'only on acceptance',
      'Only an acceptance names the knowledge it reviewed.',
    );
  if (reviewed.basis === 'no_run') {
    if (reviewedRunId)
      throw invalid(
        'reviewedKnowledge.basis',
        'a reviewed run is named',
        'You named the run you reviewed; send the knowledge shown for that run.',
      );
    return;
  }
  if (!reviewedRunId || reviewed.runId.toLowerCase() !== reviewedRunId.toLowerCase())
    throw invalid(
      'reviewedKnowledge.runId',
      'not the reviewed run',
      'The knowledge you reviewed was shown for another run than the one you name. Check the knowledge of the run you reviewed.',
    );
  const seen = new Set(reviewed.correctionKeys);
  const unseen = (await runCorrections(trx, tenantId, reviewedRunId, true)).filter(
    (k) => !seen.has(k),
  );
  if (unseen.length)
    throw new DomainError(
      'review_knowledge_changed',
      `Knowledge this run received was corrected since you opened this review (${
        unseen.length === 1 ? 'one version' : `${unseen.length} versions`
      }). Nothing was accepted. Check the refreshed list, then accept again.`,
      {
        errors: [
          {
            path: 'reviewedKnowledge.correctionKeys',
            message: 'The corrected knowledge of this run changed.',
          },
        ],
      },
    );
}
