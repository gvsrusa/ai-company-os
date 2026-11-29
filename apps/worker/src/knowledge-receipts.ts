import type { Transaction } from 'kysely';
import { knowledgeProvenance, searchKnowledge, type DB } from '@aicos/database';
import { KNOWLEDGE_KINDS, KNOWLEDGE_SCOPE_TYPES } from '@aicos/domain';
import { ToolInputError } from './coding.js';

export const KNOWLEDGE_SEARCH_TOOL = 'knowledge_search';
/** Most items one call returns (and so the most receipts one call records). */
export const KNOWLEDGE_SEARCH_LIMIT = 10;
/** Characters of an item's body the tool returns. */
const BODY_CHARS = 2000;

type Trx = Transaction<DB>;

function optionalEnum<T extends string>(
  v: unknown,
  allowed: readonly T[],
  name: string,
): T | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v))
    throw new ToolInputError(`${name} must be one of ${allowed.join(', ')}`);
  return v as T;
}

interface ToolItemSource {
  id: string;
  kind: string;
  title: string;
  body: string;
  scope_type: string;
  scope_id: string;
  classification: string;
}
const toolItem = (h: ToolItemSource, trust: ReturnType<typeof knowledgeProvenance>) => ({
  id: h.id,
  kind: h.kind,
  title: h.title,
  body: h.body.length > BODY_CHARS ? `${h.body.slice(0, BODY_CHARS)}…` : h.body,
  scope: { type: h.scope_type, id: h.scope_id },
  classification: h.classification,
  ...trust,
});

/** The marker a receipt-recording success event carries (ADR-0160). */
function marker(payload: unknown): { truncated: boolean } | null {
  const m = (payload as Record<string, unknown> | null)?.knowledgeReceipts as
    { truncated?: unknown } | undefined;
  return m && typeof m.truncated === 'boolean' ? { truncated: m.truncated } : null;
}

export interface KnowledgeSearchOutcome {
  data: unknown;
  /** Fields the TOOL_SUCCEEDED event carries. */
  event: Record<string, unknown>;
  /** Writes the call's receipts once its success event is inserted; null on a replay. */
  record: ((trx: Trx) => Promise<void>) | null;
}

/**
 * ADR-0160: the `knowledge_search` tool with receipts. A first execution searches (the run-bound
 * role already hides other companies and restricted items) and returns a writer for one receipt
 * per returned item version: the call's event sequence, the result position, the version id and
 * its freshness at retrieval, never its text. A replay of a call whose success event already
 * committed rebuilds the same result from its receipts (item content is immutable), so the run
 * is given exactly what was recorded, and nothing is written twice. Any other event already at
 * the sequence (an earlier attempt's recorded failure, or a success recorded before receipts
 * existed) is left as it is: the search runs and nothing is recorded.
 */
export async function knowledgeSearchTool(
  trx: Trx,
  env: { tenantId: string; runId: string },
  companyId: string,
  eventSeq: number,
  args: Record<string, unknown>,
): Promise<KnowledgeSearchOutcome> {
  const prior = await trx
    .selectFrom('run_events')
    .select(['type', 'payload'])
    .where('tenant_id', '=', env.tenantId)
    .where('run_id', '=', env.runId)
    .where('seq', '=', eventSeq)
    .executeTakeFirst();
  const recorded = prior?.type === 'TOOL_SUCCEEDED' ? marker(prior.payload) : null;
  if (recorded)
    return { data: await replay(trx, env, eventSeq, recorded), event: {}, record: null };

  const q = typeof args.query === 'string' ? args.query.trim() : '';
  if (q.length < 2 || q.length > 200) throw new ToolInputError('query must be 2-200 characters');
  const kind = optionalEnum(args.kind, KNOWLEDGE_KINDS, 'kind');
  const scopeType = optionalEnum(args.scopeType, KNOWLEDGE_SCOPE_TYPES, 'scopeType');
  const r = await searchKnowledge(trx, companyId, {
    q,
    kind,
    scopeType,
    statuses: ['current', 'stale'],
    includeRestricted: false,
    limit: KNOWLEDGE_SEARCH_LIMIT,
  });
  const now = new Date();
  const hits = r.items.map((h) => ({ h, trust: knowledgeProvenance(h, now) }));
  return {
    data: {
      coverage: 'recorded_knowledge_only',
      truncated: r.truncated,
      items: hits.map(({ h, trust }) => toolItem(h, trust)),
    },
    event: { knowledgeReceipts: { truncated: r.truncated } },
    record: prior
      ? null
      : async (t) => {
          if (!hits.length) return;
          await t
            .insertInto('knowledge_receipts')
            .values(
              hits.map(({ h, trust }, i) => ({
                tenant_id: env.tenantId,
                company_id: companyId,
                run_id: env.runId,
                event_seq: eventSeq,
                position: i + 1,
                knowledge_item_id: h.id,
                item_status: trust.freshness.status === 'stale' ? 'stale' : 'current',
                age_days: trust.freshness.ageDays,
                expired: trust.freshness.isExpired,
              })),
            )
            .onConflict((oc) =>
              oc.columns(['tenant_id', 'run_id', 'event_seq', 'position']).doNothing(),
            )
            .execute();
        },
  };
}

/** The recorded result of a committed call, rebuilt from its receipts and the immutable items. */
async function replay(
  trx: Trx,
  env: { tenantId: string; runId: string },
  eventSeq: number,
  m: { truncated: boolean },
) {
  const rows = await trx
    .selectFrom('knowledge_receipts as r')
    .innerJoin('knowledge_items as k', (j) =>
      j.onRef('k.tenant_id', '=', 'r.tenant_id').onRef('k.id', '=', 'r.knowledge_item_id'),
    )
    .select([
      'k.id',
      'k.kind',
      'k.title',
      'k.body',
      'k.scope_type',
      'k.scope_id',
      'k.classification',
      'k.source_type',
      'k.source_uri',
      'k.source_revision',
      'k.captured_at',
      'k.valid_until',
      'r.item_status',
      'r.age_days',
      'r.expired',
    ])
    .where('r.tenant_id', '=', env.tenantId)
    .where('r.run_id', '=', env.runId)
    .where('r.event_seq', '=', eventSeq)
    .orderBy('r.position')
    .execute();
  return {
    coverage: 'recorded_knowledge_only',
    truncated: m.truncated,
    items: rows.map((h) => {
      const { provenance } = knowledgeProvenance({ ...h, status: h.item_status }, new Date());
      return toolItem(h, {
        provenance,
        freshness: {
          status: h.item_status,
          ageDays: h.age_days,
          validUntil: h.valid_until ? h.valid_until.toISOString() : null,
          isExpired: h.expired,
        },
      });
    }),
  };
}
