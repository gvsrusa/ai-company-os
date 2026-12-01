import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  RUN_EVENT_PAGE_MAX,
  RUN_KNOWLEDGE_CALLS_MAX,
  RUN_KNOWLEDGE_CHANGES_MAX,
  RUN_KNOWLEDGE_RETRIEVALS_MAX,
  type KnowledgeAcceptedWork,
  type KnowledgeAcceptedWorkReview,
  type KnowledgeAcceptedWorkReviewCreate,
  type KnowledgeAcceptedWorkReviewResult,
  type KnowledgeVersionReceipts,
  type RunKnowledgeChanges,
  type RunKnowledgeReceived,
  type TaskKnowledgeOrigin,
} from '@aicos/contracts';
import { DomainError, type RunState, type TaskState } from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
  type KnowledgeKind,
  type KnowledgeStatus,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { Ctx } from './knowledge.service.js';
import { runCorrections } from './review-knowledge.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;
type Classification = 'public' | 'internal' | 'confidential' | 'restricted';

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const badCursor = () =>
  new DomainError('invalid_cursor', 'The cursor is not valid for this list; start from page one.');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Run view continuation: the last receipt's `(eventSeq, position)`. */
function runCursor(c: string | undefined): { seq: number; pos: number } {
  if (c === undefined) return { seq: -1, pos: 0 };
  const m = /^(\d{1,9})\.(\d{1,2})$/.exec(c);
  if (!m) throw badCursor();
  return { seq: Number(m[1]), pos: Number(m[2]) };
}
/** Item view continuation: the last run's latest receipt (microseconds since the epoch) and id. */
function itemCursor(c: string | undefined): { us: string; runId: string } | null {
  if (c === undefined) return null;
  const m = /^(\d{1,20})\.([0-9a-f-]{36})$/.exec(c);
  if (!m?.[1] || !m[2] || !UUID.test(m[2])) throw badCursor();
  return { us: m[1], runId: m[2] };
}

/**
 * The item versions (of `ids`) whose receipts this reader may see: the version itself is
 * readable (knowledge_items RLS) and so is every successor up to the current head. A successor
 * the reader cannot read (say, a restricted replacement) hides the whole earlier lineage.
 */
const visibleLineage = (tenantId: string, ids: ReturnType<typeof sql>) => sql`
  chain AS (
    SELECT k.id AS start_id, k.superseded_by AS next_id, 0 AS depth
      FROM knowledge_items k
     WHERE k.tenant_id = ${tenantId}::uuid AND k.id IN (${ids})
    UNION ALL
    SELECT c.start_id, k.superseded_by, c.depth + 1
      FROM chain c
      JOIN knowledge_items k ON k.tenant_id = ${tenantId}::uuid AND k.id = c.next_id
     WHERE c.depth < 10000
  ),
  visible AS (SELECT start_id FROM chain GROUP BY start_id HAVING bool_or(next_id IS NULL))`;

/**
 * ADR-0160: receipts of what `knowledge_search` returned to runs, in both directions. Every
 * read is a bounded query under the reader's tenant (RLS), with item visibility (including a
 * restricting successor) applied before any count or page is formed, so totals and pages never
 * reveal a version the reader cannot read. A receipt says what the tool returned, not that the
 * model relied on it.
 */
@Injectable()
export class KnowledgeReceiptsService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  /** "Knowledge received": a run's knowledge_search calls and its visible receipts, paged. */
  async run(
    scope: TenantScope,
    runId: string,
    q: { cursor?: string | undefined; limit: number },
  ): Promise<In<typeof RunKnowledgeReceived>> {
    const after = runCursor(q.cursor);
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'company_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const t = scope.tenantId;
      const receipts = sql`SELECT r.* FROM knowledge_receipts r
                            WHERE r.tenant_id = ${t}::uuid AND r.run_id = ${runId}::uuid`;
      const vis = sql`WITH RECURSIVE rec AS (${receipts}),
        ${visibleLineage(t, sql`SELECT knowledge_item_id FROM rec`)},
        vis AS (SELECT rec.* FROM rec JOIN visible v ON v.start_id = rec.knowledge_item_id)`;
      const { rows: perCall } = await sql<{ event_seq: number; n: number }>`
        ${vis} SELECT event_seq, count(*)::int AS n FROM vis GROUP BY event_seq`.execute(trx);
      const counts = new Map(perCall.map((r) => [r.event_seq, r.n]));
      const { rows: page } = await sql<{
        event_seq: number;
        position: number;
        received_at: Date;
        item_status: 'current' | 'stale';
        age_days: number;
        expired: boolean;
        id: string;
        kind: KnowledgeKind;
        title: string;
        classification: Classification;
        status: KnowledgeStatus;
        superseded_by: string | null;
      }>`
        ${vis}
        SELECT vis.event_seq, vis.position, vis.received_at, vis.item_status, vis.age_days,
               vis.expired, k.id, k.kind, k.title, k.classification, k.status, k.superseded_by
          FROM vis
          JOIN knowledge_items k ON k.tenant_id = vis.tenant_id AND k.id = vis.knowledge_item_id
         WHERE (vis.event_seq, vis.position) > (${after.seq}::int, ${after.pos}::int)
         ORDER BY vis.event_seq, vis.position
         LIMIT ${q.limit + 1}`.execute(trx);
      const calls = await this.calls(trx, t, runId);
      const items = page.slice(0, q.limit);
      const last = items.at(-1);
      return {
        runId,
        companyId: run.company_id,
        calls: calls.slice(0, RUN_KNOWLEDGE_CALLS_MAX).map((c) => ({
          eventSeq: c.seq,
          place: {
            seq: c.seq,
            position: c.position,
            pageAfter: c.position <= RUN_EVENT_PAGE_MAX ? -1 : (c.page_after ?? -1),
          },
          at: new Date(c.created_at).toISOString(),
          recorded: c.recorded,
          received: c.recorded ? (counts.get(c.seq) ?? 0) : null,
        })),
        callsTruncated: calls.length > RUN_KNOWLEDGE_CALLS_MAX,
        total: perCall.reduce((s, r) => s + r.n, 0),
        items: items.map((r) => ({
          eventSeq: r.event_seq,
          position: r.position,
          receivedAt: new Date(r.received_at).toISOString(),
          atRetrieval: { status: r.item_status, ageDays: r.age_days, expired: r.expired },
          item: {
            id: r.id,
            kind: r.kind,
            title: r.title,
            classification: r.classification,
            status: r.status,
            supersededBy: r.superseded_by,
          },
        })),
        next: page.length > q.limit && last ? `${last.event_seq}.${last.position}` : null,
      };
    });
  }

  /** The run's successful knowledge_search calls, each with its inspector place. */
  private async calls(trx: Trx, tenantId: string, runId: string) {
    const { rows } = await sql<{
      seq: number;
      position: number;
      page_after: number | null;
      created_at: Date;
      recorded: boolean;
    }>`
      WITH ev AS (
        SELECT e.seq, e.type, e.payload, e.created_at,
               (row_number() OVER (ORDER BY e.seq))::int AS position
          FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = ${runId}::uuid
      )
      SELECT ev.seq, ev.position, ev.created_at, (ev.payload ? 'knowledgeReceipts') AS recorded,
             (SELECT p.seq FROM ev p
               WHERE p.position = ((ev.position - 1) / ${RUN_EVENT_PAGE_MAX}) * ${RUN_EVENT_PAGE_MAX}) AS page_after
        FROM ev
       WHERE ev.type = 'TOOL_SUCCEEDED' AND ev.payload->>'tool' = 'knowledge_search'
       ORDER BY ev.seq
       LIMIT ${RUN_KNOWLEDGE_CALLS_MAX + 1}`.execute(trx);
    return rows;
  }

  /**
   * ADR-0166: "Knowledge changed since this run": the versions the run's committed receipts
   * show it was given that are now superseded or invalidated, one row per version with each
   * retrieval of it. The lineage visibility rule is applied before any row or count. Read-only.
   */
  async changes(scope: TenantScope, runId: string): Promise<In<typeof RunKnowledgeChanges>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const run = await trx
        .selectFrom('agent_runs')
        .select(['id', 'company_id', 'task_id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', runId)
        .executeTakeFirst();
      if (!run) throw notFound();
      const t = scope.tenantId;
      const receipts = sql`SELECT r.* FROM knowledge_receipts r
                            WHERE r.tenant_id = ${t}::uuid AND r.run_id = ${runId}::uuid`;
      const { rows } = await sql<{
        id: string;
        n: number;
        total: number;
        first_at: Date;
        last_at: Date;
        item_status: 'current' | 'stale';
        age_days: number;
        expired: boolean;
        seqs: number[];
        positions: number[];
        ats: Date[];
        kind: KnowledgeKind;
        title: string;
        classification: Classification;
        status: KnowledgeStatus;
        superseded_by: string | null;
        invalidated_at: Date | null;
        invalidation_reason: string | null;
        s_title: string | null;
        s_status: KnowledgeStatus | null;
        s_created: Date | null;
      }>`
        WITH RECURSIVE rec AS (${receipts}),
        ${visibleLineage(t, sql`SELECT knowledge_item_id FROM rec`)},
        vis AS (SELECT rec.* FROM rec JOIN visible v ON v.start_id = rec.knowledge_item_id),
        changed AS (
          SELECT vis.knowledge_item_id AS id, count(*)::int AS n,
                 min(vis.received_at) AS first_at, max(vis.received_at) AS last_at,
                 (array_agg(vis.item_status ORDER BY vis.received_at DESC, vis.event_seq DESC))[1] AS item_status,
                 (array_agg(vis.age_days ORDER BY vis.received_at DESC, vis.event_seq DESC))[1] AS age_days,
                 (array_agg(vis.expired ORDER BY vis.received_at DESC, vis.event_seq DESC))[1] AS expired,
                 (array_agg(vis.event_seq ORDER BY vis.event_seq, vis.position))[1:${sql.lit(RUN_KNOWLEDGE_RETRIEVALS_MAX)}] AS seqs,
                 (array_agg(vis.position ORDER BY vis.event_seq, vis.position))[1:${sql.lit(RUN_KNOWLEDGE_RETRIEVALS_MAX)}] AS positions,
                 (array_agg(vis.received_at ORDER BY vis.event_seq, vis.position))[1:${sql.lit(RUN_KNOWLEDGE_RETRIEVALS_MAX)}] AS ats
            FROM vis
            JOIN knowledge_items k ON k.tenant_id = vis.tenant_id AND k.id = vis.knowledge_item_id
           WHERE k.status IN ('superseded', 'invalidated')
           GROUP BY vis.knowledge_item_id
        )
        SELECT c.*, (count(*) OVER ())::int AS total, k.kind, k.title, k.classification,
               k.status, k.superseded_by, k.invalidated_at, k.invalidation_reason,
               s.title AS s_title, s.status AS s_status, s.created_at AS s_created
          FROM changed c
          JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = c.id
          LEFT JOIN knowledge_items s ON s.tenant_id = k.tenant_id AND s.id = k.superseded_by
         ORDER BY c.last_at DESC, c.id
         LIMIT ${RUN_KNOWLEDGE_CHANGES_MAX}`.execute(trx);
      // The lineage's latest version of each superseded one (every step is readable: visible).
      const superseded = rows.filter((r) => r.status === 'superseded').map((r) => r.id);
      const { rows: heads } = superseded.length
        ? await sql<{
            start_id: string;
            id: string;
            title: string;
            status: KnowledgeStatus;
            created_at: Date;
          }>`
            WITH RECURSIVE walk AS (
              SELECT k.id AS start_id, k.id AS cur_id, 0 AS depth
                FROM knowledge_items k
               WHERE k.tenant_id = ${t}::uuid AND k.id = ANY(${superseded}::uuid[])
              UNION ALL
              SELECT w.start_id, k.superseded_by, w.depth + 1
                FROM walk w
                JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = w.cur_id
               WHERE k.superseded_by IS NOT NULL AND w.depth < 10000
            ),
            head AS (
              SELECT DISTINCT ON (start_id) start_id, cur_id FROM walk ORDER BY start_id, depth DESC
            )
            SELECT h.start_id, k.id, k.title, k.status, k.created_at
              FROM head h JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = h.cur_id`.execute(
            trx,
          )
        : { rows: [] };
      const headOf = new Map(heads.map((h) => [h.start_id, h]));
      const seqs = [...new Set(rows.flatMap((r) => r.seqs))];
      const places = await this.places(trx, t, runId, seqs);
      const { rows: searches } = await sql<{ seq: number; recorded: boolean }>`
        SELECT e.seq, (e.payload ? 'knowledgeReceipts') AS recorded
          FROM run_events e
         WHERE e.tenant_id = ${t}::uuid AND e.run_id = ${runId}::uuid
           AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' = 'knowledge_search'
         ORDER BY e.seq`.execute(trx);
      const unrecorded = searches.filter((c) => !c.recorded).map((c) => c.seq);
      const unrecordedPlaces = await this.places(trx, t, runId, unrecorded.slice(0, 20));
      // ADR-0186: the whole set's keys (listed or not), which an acceptance names.
      const correctionKeys = await runCorrections(trx, t, runId, false);
      const iso = (d: Date) => new Date(d).toISOString();
      const items: In<typeof RunKnowledgeChanges>['items'] = [];
      for (const r of rows) {
        let correction: In<typeof RunKnowledgeChanges>['items'][number]['correction'];
        if (r.status === 'superseded') {
          const head = headOf.get(r.id);
          if (!r.superseded_by || !r.s_title || !r.s_status || !r.s_created || !head) continue;
          correction = {
            kind: 'superseded',
            at: iso(r.s_created),
            successor: {
              id: r.superseded_by,
              title: r.s_title,
              status: r.s_status,
              createdAt: iso(r.s_created),
            },
            current: {
              id: head.id,
              title: head.title,
              status: head.status,
              createdAt: iso(head.created_at),
            },
          };
        } else {
          correction = {
            kind: 'invalidated',
            at: r.invalidated_at ? iso(r.invalidated_at) : null,
            reason: r.invalidation_reason,
          };
        }
        const retrievals = r.seqs.flatMap((seq, i) => {
          const place = places.get(seq);
          const position = r.positions[i];
          const at = r.ats[i];
          return place && position !== undefined && at
            ? [{ eventSeq: seq, position, receivedAt: iso(at), place }]
            : [];
        });
        items.push({
          version: {
            id: r.id,
            kind: r.kind,
            title: r.title,
            classification: r.classification,
            status: r.status === 'superseded' ? 'superseded' : 'invalidated',
          },
          correction,
          receipts: r.n,
          firstReceivedAt: iso(r.first_at),
          lastReceivedAt: iso(r.last_at),
          atRetrieval: { status: r.item_status, ageDays: r.age_days, expired: r.expired },
          retrievals,
          retrievalsTruncated: r.n > retrievals.length,
        });
      }
      return {
        runId,
        taskId: run.task_id,
        companyId: run.company_id,
        total: rows[0]?.total ?? 0,
        correctionKeys,
        items,
        searches: searches.length,
        unrecordedSearches: unrecorded.length,
        unrecorded: unrecorded.flatMap((seq) => {
          const p = unrecordedPlaces.get(seq);
          return p ? [p] : [];
        }),
      };
    });
  }

  /** The run inspector place of each of the run's events `seqs`. */
  private async places(trx: Trx, tenantId: string, runId: string, seqs: number[]) {
    if (seqs.length === 0)
      return new Map<number, { seq: number; position: number; pageAfter: number }>();
    const { rows } = await sql<{ seq: number; position: number; page_after: number | null }>`
      WITH ev AS (
        SELECT e.seq, (row_number() OVER (ORDER BY e.seq))::int AS position
          FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = ${runId}::uuid
      )
      SELECT ev.seq, ev.position,
             (SELECT p.seq FROM ev p
               WHERE p.position = ((ev.position - 1) / ${RUN_EVENT_PAGE_MAX}) * ${RUN_EVENT_PAGE_MAX}) AS page_after
        FROM ev
       WHERE ev.seq = ANY(${seqs}::int[])`.execute(trx);
    return new Map(
      rows.map((r) => [
        r.seq,
        {
          seq: r.seq,
          position: r.position,
          pageAfter: r.position <= RUN_EVENT_PAGE_MAX ? -1 : (r.page_after ?? -1),
        },
      ]),
    );
  }

  /** "Runs that received this version": one row per run, latest receipt first, paged. */
  async version(
    scope: TenantScope,
    knowledgeId: string,
    q: { cursor?: string | undefined; limit: number },
  ): Promise<In<typeof KnowledgeVersionReceipts>> {
    const after = itemCursor(q.cursor);
    return withTenantTx(this.db, scope, async (trx) => {
      const t = scope.tenantId;
      // RLS: another tenant's version, or a restricted one for a member, is not found.
      const item = await trx
        .selectFrom('knowledge_items')
        .select(['id', 'company_id'])
        .where('tenant_id', '=', t)
        .where('id', '=', knowledgeId)
        .executeTakeFirst();
      if (!item) throw notFound();
      const unrecorded = await sql<{ n: number }>`
        SELECT count(*)::int AS n FROM run_events e
         WHERE e.tenant_id = ${t}::uuid AND e.company_id = ${item.company_id}::uuid
           AND e.type = 'TOOL_SUCCEEDED' AND e.payload->>'tool' = 'knowledge_search'
           AND NOT (e.payload ? 'knowledgeReceipts')`.execute(trx);
      const groups = sql`WITH RECURSIVE ${visibleLineage(t, sql`${knowledgeId}::uuid`)},
        g AS (
          SELECT r.run_id, count(*)::int AS n, min(r.received_at) AS first_at,
                 max(r.received_at) AS last_at,
                 (extract(epoch FROM max(r.received_at)) * 1000000)::bigint AS last_us,
                 (array_agg(r.event_seq ORDER BY r.received_at DESC, r.event_seq DESC))[1] AS last_seq,
                 (array_agg(r.item_status ORDER BY r.received_at DESC, r.event_seq DESC))[1] AS item_status,
                 (array_agg(r.age_days ORDER BY r.received_at DESC, r.event_seq DESC))[1] AS age_days,
                 (array_agg(r.expired ORDER BY r.received_at DESC, r.event_seq DESC))[1] AS expired
            FROM knowledge_receipts r
            JOIN visible v ON v.start_id = r.knowledge_item_id
           WHERE r.tenant_id = ${t}::uuid AND r.knowledge_item_id = ${knowledgeId}::uuid
           GROUP BY r.run_id
        )`;
      const total = await sql<{ n: number }>`${groups} SELECT count(*)::int AS n FROM g`.execute(
        trx,
      );
      const { rows } = await sql<{
        run_id: string;
        n: number;
        first_at: Date;
        last_at: Date;
        last_us: string;
        last_seq: number;
        item_status: 'current' | 'stale';
        age_days: number;
        expired: boolean;
        task_id: string;
        task_title: string;
        agent_id: string;
        agent_name: string;
        state: RunState;
      }>`
        ${groups}
        SELECT g.*, ar.task_id, ar.agent_id, ar.state, ta.title AS task_title, ag.name AS agent_name
          FROM g
          JOIN agent_runs ar ON ar.tenant_id = ${t}::uuid AND ar.id = g.run_id
          JOIN tasks ta ON ta.tenant_id = ar.tenant_id AND ta.id = ar.task_id
          JOIN agents ag ON ag.tenant_id = ar.tenant_id AND ag.id = ar.agent_id
         WHERE ${
           after
             ? sql`(g.last_us < ${after.us}::numeric
                    OR (g.last_us = ${after.us}::numeric AND g.run_id < ${after.runId}::uuid))`
             : sql`true`
         }
         ORDER BY g.last_us DESC, g.run_id DESC
         LIMIT ${q.limit + 1}`.execute(trx);
      const items = rows.slice(0, q.limit);
      const last = items.at(-1);
      return {
        knowledgeId,
        total: total.rows[0]?.n ?? 0,
        items: items.map((r) => ({
          runId: r.run_id,
          taskId: r.task_id,
          taskTitle: r.task_title,
          agentId: r.agent_id,
          agentName: r.agent_name,
          state: r.state,
          receipts: r.n,
          firstReceivedAt: new Date(r.first_at).toISOString(),
          lastReceivedAt: new Date(r.last_at).toISOString(),
          lastEventSeq: r.last_seq,
          atRetrieval: { status: r.item_status, ageDays: r.age_days, expired: r.expired },
        })),
        next: rows.length > q.limit && last ? `${last.last_us}.${last.run_id}` : null,
        unrecordedSearches: unrecorded.rows[0]?.n ?? 0,
      };
    });
  }

  /**
   * The version's correction as the reader may see it: for a superseded version, the direct
   * successor and the lineage head, every step readable (else null: the lineage is hidden); for
   * an invalidated one, the invalidation. `key` is what a decision binds to (ADR-0176). With
   * `lock`, the version and every lineage step are held `FOR SHARE` (a supersession or
   * invalidation waits) and the walk is repeated under the locks.
   */
  private async correctionOf(trx: Trx, t: string, knowledgeId: string, lock: boolean) {
    let q = trx
      .selectFrom('knowledge_items')
      .select(['id', 'status', 'superseded_by', 'invalidated_at', 'invalidation_reason'])
      .where('tenant_id', '=', t)
      .where('id', '=', knowledgeId);
    if (lock) q = q.forShare();
    // RLS: another tenant's version, or a restricted one for a member, is not found.
    const item = await q.executeTakeFirst();
    if (!item) return null;
    const iso = (d: Date) => new Date(d).toISOString();
    const none = { item, correction: null, correctedAt: null, key: null };
    if (item.status === 'invalidated')
      return {
        item,
        correction: {
          kind: 'invalidated' as const,
          at: item.invalidated_at ? iso(item.invalidated_at) : null,
          reason: item.invalidation_reason,
        },
        correctedAt: item.invalidated_at,
        key: {
          kind: 'invalidated' as const,
          successorId: null,
          headId: null,
          headInvalidated: false,
        },
      };
    if (item.status !== 'superseded') return none;
    const walk = async () => {
      const { rows } = await sql<{
        id: string | null;
        title: string;
        status: KnowledgeStatus;
        created_at: Date;
        depth: number;
      }>`
        WITH RECURSIVE walk AS (
          SELECT k.superseded_by AS cur_id, 1 AS depth
            FROM knowledge_items k
           WHERE k.tenant_id = ${t}::uuid AND k.id = ${knowledgeId}::uuid
          UNION ALL
          SELECT k.superseded_by, w.depth + 1
            FROM walk w
            JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = w.cur_id
           WHERE k.superseded_by IS NOT NULL AND w.depth < 10000
        )
        SELECT k.id, k.title, k.status, k.created_at, w.depth
          FROM walk w
          LEFT JOIN knowledge_items k ON k.tenant_id = ${t}::uuid AND k.id = w.cur_id
         ORDER BY w.depth`.execute(trx);
      return rows;
    };
    let lineage = await walk();
    if (lock) {
      const ids = lineage.flatMap((l) => (l.id ? [l.id] : []));
      if (ids.length)
        await trx
          .selectFrom('knowledge_items')
          .select('id')
          .where('tenant_id', '=', t)
          .where('id', 'in', ids)
          .forShare()
          .execute();
      lineage = await walk();
    }
    const successor = lineage[0];
    const head = lineage.at(-1);
    // A successor (and the lineage head) the reader cannot read hides everything below. Every
    // step readable, the last one the head (no further successor).
    if (
      !successor?.id ||
      !head?.id ||
      lineage.some((l) => l.id === null) ||
      head.status === 'superseded'
    )
      return none;
    const ref = (r: { id: string; title: string; status: KnowledgeStatus; created_at: Date }) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      createdAt: iso(r.created_at),
    });
    return {
      item,
      correction: {
        kind: 'superseded' as const,
        at: iso(successor.created_at),
        successor: ref({ ...successor, id: successor.id }),
        current: ref({ ...head, id: head.id }),
      },
      correctedAt: successor.created_at,
      key: {
        kind: 'superseded' as const,
        successorId: successor.id,
        headId: head.id,
        headInvalidated: head.status === 'invalidated',
      },
    };
  }

  /**
   * ADR-0173: "Accepted work to revisit" on a corrected version: acceptances whose recorded
   * reviewed run (the exact `reviewed_run_id` on the immutable acceptance receipt) has committed
   * receipts of this version, recorded before the correction (the successor's write, or the
   * invalidation). One row per acceptance (its retrievals folded), latest acceptance first. The
   * lineage visibility rule is applied before the count and the page. Each row carries the team's
   * decision for exactly this correction (ADR-0176), if any. Read-only.
   */
  async acceptedWork(
    scope: TenantScope,
    knowledgeId: string,
    q: {
      cursor?: string | undefined;
      limit: number;
      review?: 'undecided' | undefined;
      project?: string | undefined;
    },
  ): Promise<In<typeof KnowledgeAcceptedWork>> {
    const after = itemCursor(q.cursor);
    return withTenantTx(this.db, scope, async (trx) => {
      const t = scope.tenantId;
      const c = await this.correctionOf(trx, t, knowledgeId, false);
      if (!c) throw notFound();
      const { item, correction, correctedAt, key } = c;
      const empty = { knowledgeId, status: item.status, total: 0, items: [], next: null };
      if (!correction || !key) return { ...empty, correction: null };
      // Without a correction time nothing can be shown to postdate an acceptance.
      if (correctedAt === null) return { ...empty, correction };
      const iso = (d: Date) => new Date(d).toISOString();
      const groups = sql`WITH RECURSIVE ${visibleLineage(t, sql`${knowledgeId}::uuid`)},
        g AS (
          SELECT a.transition_id, a.task_id, a.reviewed_run_id AS run_id,
                 a.created_at AS accepted_at, a.task_version, a.task_title,
                 (extract(epoch FROM a.created_at) * 1000000)::bigint AS acc_us,
                 count(*)::int AS n, min(r.received_at) AS first_at, max(r.received_at) AS last_at,
                 (array_agg(r.event_seq ORDER BY r.received_at DESC, r.event_seq DESC))[1] AS last_seq
            FROM knowledge_receipts r
            JOIN visible v ON v.start_id = r.knowledge_item_id
            JOIN agent_runs ar ON ar.tenant_id = r.tenant_id AND ar.id = r.run_id
            JOIN task_acceptance_receipts a
              ON a.tenant_id = r.tenant_id AND a.task_id = ar.task_id
             AND a.reviewed_run_id = r.run_id
           WHERE r.tenant_id = ${t}::uuid AND r.knowledge_item_id = ${knowledgeId}::uuid
             AND a.created_at < ${correctedAt}::timestamptz
             ${
               // ADR-0181: one project's tasks, and only rows nobody decided for this correction.
               q.project
                 ? sql`AND EXISTS (SELECT 1 FROM tasks tp WHERE tp.tenant_id = a.tenant_id
                                      AND tp.id = a.task_id AND tp.project_id = ${q.project}::uuid)`
                 : sql``
             }
             ${
               q.review === 'undecided'
                 ? sql`AND NOT EXISTS (${this.reviewFor(t, knowledgeId, sql`a.transition_id`, key)})`
                 : sql``
             }
           GROUP BY a.transition_id, a.task_id, a.reviewed_run_id, a.created_at, a.task_version,
                    a.task_title
        )`;
      const total = await sql<{ n: number }>`${groups} SELECT count(*)::int AS n FROM g`.execute(
        trx,
      );
      const { rows } = await sql<{
        transition_id: string;
        task_id: string;
        run_id: string;
        accepted_at: Date;
        task_version: number;
        task_title: string;
        acc_us: string;
        n: number;
        first_at: Date;
        last_at: Date;
        last_seq: number;
        title: string;
        task_state: TaskState;
        run_state: RunState;
        agent_name: string;
        position: number;
        page_after: number | null;
        rv_id: string | null;
        rv_outcome: 'no_change' | 'follow_up' | null;
        rv_reason: string | null;
        rv_task_id: string | null;
        rv_task_title: string | null;
        rv_task_state: TaskState | null;
        rv_by: string | null;
        rv_at: Date | null;
      }>`
        ${groups}
        SELECT g.*, ta.title, ta.state AS task_state, ar.state AS run_state, ag.name AS agent_name,
               pos.position, pa.seq AS page_after,
               rv.id AS rv_id, rv.outcome AS rv_outcome, rv.reason AS rv_reason,
               rv.follow_up_task_id AS rv_task_id, ft.title AS rv_task_title,
               ft.state AS rv_task_state, rv.created_by AS rv_by, rv.created_at AS rv_at
          FROM g
          JOIN agent_runs ar ON ar.tenant_id = ${t}::uuid AND ar.id = g.run_id
          JOIN tasks ta ON ta.tenant_id = ar.tenant_id AND ta.id = g.task_id
          JOIN agents ag ON ag.tenant_id = ar.tenant_id AND ag.id = ar.agent_id
          CROSS JOIN LATERAL (
            SELECT count(*)::int AS position FROM run_events e
             WHERE e.tenant_id = ${t}::uuid AND e.run_id = g.run_id AND e.seq <= g.last_seq) pos
          LEFT JOIN LATERAL (
            SELECT e.seq FROM run_events e
             WHERE e.tenant_id = ${t}::uuid AND e.run_id = g.run_id
             ORDER BY e.seq
             OFFSET greatest(((pos.position - 1) / ${RUN_EVENT_PAGE_MAX}) * ${RUN_EVENT_PAGE_MAX} - 1, 0)
             LIMIT 1) pa ON true
          LEFT JOIN LATERAL (${this.reviewFor(t, knowledgeId, sql`g.transition_id`, key)}) rv ON true
          LEFT JOIN tasks ft ON ft.tenant_id = ${t}::uuid AND ft.id = rv.follow_up_task_id
         WHERE ${
           after
             ? sql`(g.acc_us < ${after.us}::numeric
                    OR (g.acc_us = ${after.us}::numeric AND g.transition_id < ${after.runId}::uuid))`
             : sql`true`
         }
         ORDER BY g.acc_us DESC, g.transition_id DESC
         LIMIT ${q.limit + 1}`.execute(trx);
      const items = rows.slice(0, q.limit);
      const last = items.at(-1);
      return {
        knowledgeId,
        status: item.status,
        correction,
        total: total.rows[0]?.n ?? 0,
        items: items.map((r) => ({
          relationship: 'received_by_reviewed_run' as const,
          acceptance: {
            transitionId: r.transition_id,
            acceptedAt: iso(r.accepted_at),
            taskVersion: r.task_version,
            taskTitle: r.task_title,
          },
          task: { id: r.task_id, title: r.title, state: r.task_state },
          run: { id: r.run_id, agentName: r.agent_name, state: r.run_state },
          receipts: r.n,
          firstReceivedAt: iso(r.first_at),
          lastReceivedAt: iso(r.last_at),
          lastRetrieval: {
            eventSeq: r.last_seq,
            place: {
              seq: r.last_seq,
              position: r.position,
              pageAfter: r.position <= RUN_EVENT_PAGE_MAX ? -1 : (r.page_after ?? -1),
            },
          },
          review:
            r.rv_id && r.rv_outcome && r.rv_by && r.rv_at
              ? toReview({
                  id: r.rv_id,
                  transition_id: r.transition_id,
                  outcome: r.rv_outcome,
                  reason: r.rv_reason,
                  follow_up_task_id: r.rv_task_id,
                  task_title: r.rv_task_title,
                  task_state: r.rv_task_state,
                  created_by: r.rv_by,
                  created_at: r.rv_at,
                })
              : null,
        })),
        next: rows.length > q.limit && last ? `${last.acc_us}.${last.transition_id}` : null,
      };
    });
  }

  /** The decision on (version, acceptance) for exactly this correction (ADR-0176). */
  private reviewFor(t: string, knowledgeId: string, transition: RawBuilder<unknown>, key: Key) {
    return sql`
      SELECT rv.id, rv.outcome, rv.reason, rv.follow_up_task_id, rv.created_by, rv.created_at
        FROM knowledge_acceptance_reviews rv
       WHERE rv.tenant_id = ${t}::uuid AND rv.knowledge_item_id = ${knowledgeId}::uuid
         AND rv.transition_id = ${transition}
         AND coalesce(rv.head_id, rv.knowledge_item_id) = ${key.headId ?? knowledgeId}::uuid
         AND rv.head_invalidated = ${key.headInvalidated}
       ORDER BY rv.created_at
       LIMIT 1`;
  }

  /** The decision now on one row, with its follow-up task's current title and state. */
  private async currentReview(
    trx: Trx,
    t: string,
    knowledgeId: string,
    transitionId: string,
    key: Key,
  ): Promise<In<typeof KnowledgeAcceptedWorkReview> | null> {
    const { rows } = await sql<{
      id: string;
      outcome: 'no_change' | 'follow_up';
      reason: string | null;
      follow_up_task_id: string | null;
      created_by: string;
      created_at: Date;
      task_title: string | null;
      task_state: TaskState | null;
    }>`
      SELECT rv.*, ft.title AS task_title, ft.state AS task_state
        FROM (${this.reviewFor(t, knowledgeId, sql`${transitionId}::uuid`, key)}) rv
        LEFT JOIN tasks ft ON ft.tenant_id = ${t}::uuid AND ft.id = rv.follow_up_task_id`.execute(
      trx,
    );
    const r = rows[0];
    return r ? toReview({ ...r, transition_id: transitionId }) : null;
  }

  /**
   * ADR-0176: one decision on one "Accepted work to revisit" row: "Reviewed: no change needed"
   * with a reason, or a follow-up task. In one transaction: the version and its lineage are held
   * and rechecked (visible to the reader, corrected exactly as shown), the acceptance is
   * rechecked (its reviewed run has a committed receipt of this version, accepted before the
   * correction), then the follow-up task (only the person's title and criteria, in the accepted
   * task's project), the decision and their audit records are written. A decision already made
   * for this correction is returned unchanged (`created: false`) and nothing is written; of two
   * concurrent decisions the unique index lets one commit, and the other caller gets it.
   */
  async decide(
    ctx: Ctx,
    knowledgeId: string,
    input: In<typeof KnowledgeAcceptedWorkReviewCreate>,
  ): Promise<{ status: 200 | 201; body: In<typeof KnowledgeAcceptedWorkReviewResult> }> {
    const t = ctx.scope.tenantId;
    const transitionId = input.transitionId.toLowerCase();
    try {
      return await withTenantTx(this.db, ctx.scope, (trx) =>
        this.decideIn(trx, ctx, knowledgeId, transitionId, input),
      );
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
    }
    // Another teammate's decision committed first: answer with it, rechecked as this reader.
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const { key } = await this.eligible(trx, t, knowledgeId, transitionId, input, false);
      const review = await this.currentReview(trx, t, knowledgeId, transitionId, key);
      if (!review) throw changed();
      return { status: 200 as const, body: { created: false, review } };
    });
  }

  private async decideIn(
    trx: Trx,
    ctx: Ctx,
    knowledgeId: string,
    transitionId: string,
    input: In<typeof KnowledgeAcceptedWorkReviewCreate>,
  ): Promise<{ status: 200 | 201; body: In<typeof KnowledgeAcceptedWorkReviewResult> }> {
    const t = ctx.scope.tenantId;
    const { key, acceptance } = await this.eligible(trx, t, knowledgeId, transitionId, input, true);
    const existing = await this.currentReview(trx, t, knowledgeId, transitionId, key);
    if (existing) return { status: 200, body: { created: false, review: existing } };
    let task: { id: string; title: string; state: TaskState } | null = null;
    if (input.outcome === 'follow_up') {
      task = await trx
        .insertInto('tasks')
        .values({
          tenant_id: t,
          company_id: acceptance.company_id,
          project_id: acceptance.project_id,
          title: input.title,
          acceptance_criteria: JSON.stringify(input.acceptanceCriteria),
          assignee_agent_id: null,
          source: 'human',
          created_by: ctx.scope.userId,
        })
        .returning(['id', 'title', 'state'])
        .executeTakeFirstOrThrow();
    }
    const row = await trx
      .insertInto('knowledge_acceptance_reviews')
      .values({
        tenant_id: t,
        company_id: acceptance.company_id,
        knowledge_item_id: knowledgeId,
        transition_id: transitionId,
        task_id: acceptance.task_id,
        reviewed_run_id: acceptance.reviewed_run_id,
        correction_kind: key.kind,
        successor_id: key.successorId,
        head_id: key.headId,
        head_invalidated: key.headInvalidated,
        outcome: input.outcome,
        reason: input.outcome === 'no_change' ? input.reason : null,
        follow_up_task_id: task?.id ?? null,
        created_by: ctx.scope.userId,
      })
      .returning(['id', 'created_at'])
      .executeTakeFirstOrThrow();
    const base = { tenantId: t, actorId: ctx.scope.userId, correlationId: ctx.correlationId };
    if (task)
      await recordChange(trx, {
        ...base,
        action: 'task.created',
        resourceType: 'task',
        resourceId: task.id,
        metadata: {
          projectId: acceptance.project_id,
          title: task.title,
          source: 'human',
          followsTaskId: acceptance.task_id,
          knowledgeReviewId: row.id,
        },
        event: {
          type: 'TaskCreated',
          version: 1,
          payload: { taskId: task.id, projectId: acceptance.project_id },
        },
      });
    // References only: no knowledge title, body or reason is copied into the audit trail.
    await recordChange(trx, {
      ...base,
      action: 'knowledge.accepted_work_reviewed',
      resourceType: 'knowledge_item',
      resourceId: knowledgeId,
      metadata: {
        reviewId: row.id,
        transitionId,
        taskId: acceptance.task_id,
        outcome: input.outcome,
        followUpTaskId: task?.id ?? null,
        correction: key.kind,
        headId: key.headId,
      },
      event: {
        type: 'KnowledgeAcceptedWorkReviewed',
        version: 1,
        payload: {
          knowledgeId,
          reviewId: row.id,
          transitionId,
          outcome: input.outcome,
          followUpTaskId: task?.id ?? null,
        },
      },
    });
    return {
      status: 201,
      body: {
        created: true,
        review: toReview({
          id: row.id,
          transition_id: transitionId,
          outcome: input.outcome,
          reason: input.outcome === 'no_change' ? input.reason : null,
          follow_up_task_id: task?.id ?? null,
          task_title: task?.title ?? null,
          task_state: task?.state ?? null,
          created_by: ctx.scope.userId,
          created_at: row.created_at,
        }),
      },
    };
  }

  /**
   * The row a decision is about, rechecked now as the reader: the version readable and
   * corrected exactly as `input.correction` says (the lineage fully visible), and the acceptance
   * one whose own reviewed run has a committed receipt of this version, accepted before the
   * correction. Anything the reader cannot see, or that is not such a row, is not found; a
   * correction that moved on is `knowledge_correction_changed`.
   */
  private async eligible(
    trx: Trx,
    t: string,
    knowledgeId: string,
    transitionId: string,
    input: In<typeof KnowledgeAcceptedWorkReviewCreate>,
    lock: boolean,
  ) {
    const c = await this.correctionOf(trx, t, knowledgeId, lock);
    if (!c?.key || !c.correctedAt) throw notFound();
    const { key } = c;
    const shown = input.correction;
    if (
      shown.kind !== key.kind ||
      (shown.kind === 'superseded' &&
        (shown.successorId.toLowerCase() !== key.successorId ||
          shown.currentId.toLowerCase() !== key.headId ||
          shown.currentInvalidated !== key.headInvalidated))
    )
      throw changed();
    const acceptance = await sql<{
      task_id: string;
      company_id: string;
      reviewed_run_id: string;
      project_id: string;
    }>`
      SELECT a.task_id, a.company_id, a.reviewed_run_id, ta.project_id
        FROM task_acceptance_receipts a
        JOIN tasks ta ON ta.tenant_id = a.tenant_id AND ta.id = a.task_id
       WHERE a.tenant_id = ${t}::uuid AND a.transition_id = ${transitionId}::uuid
         AND a.reviewed_run_id IS NOT NULL
         AND a.created_at < ${c.correctedAt}::timestamptz
         AND EXISTS (
           SELECT 1 FROM knowledge_receipts r
             JOIN agent_runs ar ON ar.tenant_id = r.tenant_id AND ar.id = r.run_id
            WHERE r.tenant_id = a.tenant_id AND r.run_id = a.reviewed_run_id
              AND ar.task_id = a.task_id AND r.knowledge_item_id = ${knowledgeId}::uuid)`.execute(
      trx,
    );
    const a = acceptance.rows[0];
    if (!a) throw notFound();
    return { key, acceptance: a };
  }

  /**
   * ADR-0181: where a follow-up task came from: the ADR-0176 decision that created it, the
   * acceptance it reviews and the correction it was decided against, resolved as this reader now.
   * The task must be readable (else not found). `origin` is null, with no hint, unless the reader
   * can read the decision (its version and the head it names, RLS), the version's whole lineage
   * now (a restricted version or successor hides it) and the accepted task.
   */
  async taskOrigin(scope: TenantScope, taskId: string): Promise<In<typeof TaskKnowledgeOrigin>> {
    return withTenantTx(this.db, scope, async (trx) => {
      const t = scope.tenantId;
      const task = await trx
        .selectFrom('tasks')
        .select('id')
        .where('tenant_id', '=', t)
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!task) throw notFound();
      const none = { taskId, origin: null };
      const { rows } = await sql<{
        id: string;
        knowledge_item_id: string;
        transition_id: string;
        correction_kind: 'superseded' | 'invalidated';
        successor_id: string | null;
        head_id: string | null;
        head_invalidated: boolean;
        created_by: string;
        created_at: Date;
      }>`
        SELECT rv.id, rv.knowledge_item_id, rv.transition_id, rv.correction_kind, rv.successor_id,
               rv.head_id, rv.head_invalidated, rv.created_by, rv.created_at
          FROM knowledge_acceptance_reviews rv
         WHERE rv.tenant_id = ${t}::uuid AND rv.follow_up_task_id = ${taskId}::uuid
         LIMIT 1`.execute(trx);
      const rv = rows[0];
      if (!rv) return none;
      // The lineage as it is now, every step readable by this reader (else no key).
      const c = await this.correctionOf(trx, t, rv.knowledge_item_id, false);
      if (!c?.key) return none;
      const ids = [rv.knowledge_item_id, rv.successor_id, rv.head_id].filter(
        (x): x is string => x !== null,
      );
      const items = new Map(
        (
          await trx
            .selectFrom('knowledge_items')
            .select(['id', 'company_id', 'title', 'status'])
            .where('tenant_id', '=', t)
            .where('id', 'in', ids)
            .execute()
        ).map((k) => [k.id, k]),
      );
      const version = items.get(rv.knowledge_item_id);
      if (!version) return none;
      let correction: NonNullable<In<typeof TaskKnowledgeOrigin>['origin']>['correction'];
      if (rv.correction_kind === 'superseded') {
        const successor = rv.successor_id ? items.get(rv.successor_id) : undefined;
        const head = rv.head_id ? items.get(rv.head_id) : undefined;
        if (!successor || !head) return none;
        correction = {
          kind: 'superseded',
          successor: { id: successor.id, title: successor.title },
          current: { id: head.id, title: head.title, invalidated: rv.head_invalidated },
        };
      } else {
        correction = {
          kind: 'invalidated',
          at: c.item.invalidated_at ? new Date(c.item.invalidated_at).toISOString() : null,
        };
      }
      const acc = await sql<{
        transition_id: string;
        created_at: Date;
        task_version: number;
        task_title: string;
        reviewed_run_id: string;
        task_id: string;
        title: string;
        state: TaskState;
      }>`
        SELECT a.transition_id, a.created_at, a.task_version, a.task_title, a.reviewed_run_id,
               ta.id AS task_id, ta.title, ta.state
          FROM task_acceptance_receipts a
          JOIN tasks ta ON ta.tenant_id = a.tenant_id AND ta.id = a.task_id
         WHERE a.tenant_id = ${t}::uuid AND a.transition_id = ${rv.transition_id}::uuid
           AND a.reviewed_run_id IS NOT NULL`.execute(trx);
      const a = acc.rows[0];
      if (!a) return none;
      const k = c.key;
      const stillCurrent =
        k.kind === rv.correction_kind &&
        (k.headId ?? null) === rv.head_id &&
        (k.successorId ?? null) === rv.successor_id &&
        k.headInvalidated === rv.head_invalidated;
      return {
        taskId,
        origin: {
          reviewId: rv.id,
          decidedBy: rv.created_by,
          decidedAt: new Date(rv.created_at).toISOString(),
          knowledge: {
            id: version.id,
            companyId: version.company_id,
            title: version.title,
            status: version.status,
          },
          correction,
          stillCurrent,
          acceptance: {
            transitionId: a.transition_id,
            acceptedAt: new Date(a.created_at).toISOString(),
            taskVersion: a.task_version,
            taskTitle: a.task_title,
            reviewedRunId: a.reviewed_run_id,
            task: { id: a.task_id, title: a.title, state: a.state },
          },
        },
      };
    });
  }
}

type Key = {
  kind: 'superseded' | 'invalidated';
  successorId: string | null;
  headId: string | null;
  headInvalidated: boolean;
};

const changed = () =>
  new DomainError(
    'knowledge_correction_changed',
    'This knowledge was corrected again since the page was opened. Reload to review the current correction.',
  );

function toReview(r: {
  id: string;
  transition_id: string;
  outcome: 'no_change' | 'follow_up';
  reason: string | null;
  follow_up_task_id: string | null;
  task_title: string | null;
  task_state: TaskState | null;
  created_by: string;
  created_at: Date;
}): In<typeof KnowledgeAcceptedWorkReview> {
  return {
    id: r.id,
    transitionId: r.transition_id,
    outcome: r.outcome,
    reason: r.reason,
    followUp:
      r.follow_up_task_id && r.task_title !== null && r.task_state
        ? { taskId: r.follow_up_task_id, title: r.task_title, state: r.task_state }
        : null,
    decidedBy: r.created_by,
    decidedAt: new Date(r.created_at).toISOString(),
  };
}
