import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  RUN_EVENT_PAGE_MAX,
  RUN_EVIDENCE_CITATIONS_MAX,
  RUN_EVIDENCE_REPORTS_MAX,
  RUN_FILE_VERSIONS_MAX,
  RUN_FILES_MAX,
  RUN_FILE_DIFF_LINE_CHARS_MAX,
  RUN_FILE_DIFF_LINES_MAX,
  RUN_FILE_DIFF_SIDE_BYTES_MAX,
  type RunEvent,
  type RunEventList,
  type RunEventPlace,
  type RunEvidence,
  type RunFilesWritten,
  type RunFileComparison,
  type RunFileVersion,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { revisionOf } from './run-files.js';
import { lineDiff } from './run-evidence-diff.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;

const TERMINAL = ['RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED'] as const;

/** UTF-8 text without NUL characters, else null (not shown as text). */
function utf8(b: Buffer): string | null {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(b);
    return s.includes('\0') ? null : s;
  } catch {
    return null;
  }
}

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
      // ADR-0169: the withheld publication (at most one: the run ends with it).
      const withheld = await this.timeline(trx, scope, runId)
        .where('type', '=', 'PUBLICATION_WITHHELD')
        .orderBy('seq')
        .limit(1)
        .executeTakeFirst();
      const read = terminal
        ? ((terminal.payload as Record<string, unknown> | null)?.repeatedRead as
            { path?: unknown; seqs?: unknown } | undefined)
        : undefined;
      const readCited =
        read && typeof read === 'object'
          ? [
              ...new Set(
                (Array.isArray(read.seqs) ? read.seqs : []).filter(
                  (x): x is number => Number.isInteger(x) && (x as number) >= 0,
                ),
              ),
            ].slice(0, RUN_EVIDENCE_CITATIONS_MAX)
          : [];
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
        ...(withheld ? [withheld.seq] : []),
        ...cited,
        ...readCited,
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
        withheld: withheld ? cite(withheld) : null,
        repeatedRead:
          read && typeof read === 'object'
            ? {
                path: str(read.path),
                cited: readCited.map((seq) => ({ seq, place: places.get(seq) ?? null })),
              }
            : null,
      };
    });
  }

  /**
   * ADR-0152: the files the run wrote, one row per path, folded as of `upTo` (default: the run's
   * last recorded event). Rows come from successful `workspace_write` and `workspace_edit` events
   * in sequence order; an artifact is linked only when it is this run's own and its stored bytes
   * hash to the recorded digest, else the version stays listed as unavailable. A version is
   * labelled tested or published only when a recorded report or pull request names a workspace
   * revision equal to the one recomputed from the verified writes before it.
   */
  async files(
    scope: TenantScope,
    runId: string,
    q: { upTo?: number | undefined },
  ): Promise<In<typeof RunFilesWritten>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.visibleRun(trx, scope, runId);
      const last = await this.timeline(trx, scope, runId)
        .clearSelect()
        .select(sql<number | null>`max(seq)`.as('last'))
        .executeTakeFirstOrThrow();
      const upTo = q.upTo ?? last.last;
      if (upTo === null)
        return { upTo: null, pageSize: RUN_EVENT_PAGE_MAX, files: [], truncated: false };
      const byPath = await this.fold(trx, scope, runId, upTo);
      const paths = [...byPath.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return {
        upTo,
        pageSize: RUN_EVENT_PAGE_MAX,
        truncated: paths.length > RUN_FILES_MAX,
        // Every listed path has at least one version (it is listed because of one).
        files: paths.slice(0, RUN_FILES_MAX).flatMap((path) => {
          const all = byPath.get(path) ?? [];
          const [latest, ...earlier] = all.slice(-RUN_FILE_VERSIONS_MAX).reverse();
          return latest ? [{ path, versionCount: all.length, latest, earlier }] : [];
        }),
      };
    });
  }

  /**
   * ADR-0157: the committed write of `path` at `seq` and the path's previous committed write,
   * both resolved from this run's own events as of `upTo` (default: its last event) exactly as
   * Files written folds them, so each side carries the same availability, verification and
   * publication labels. A sequence that is not a committed write of this path in this run within
   * the bound is not found. Both artifacts are re-read with the same ownership and digest rule,
   * and their bytes are diffed only when both verify, are text and are within the size bound.
   */
  async compare(
    scope: TenantScope,
    runId: string,
    q: { path: string; seq: number; upTo?: number | undefined },
  ): Promise<In<typeof RunFileComparison>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.visibleRun(trx, scope, runId);
      const last = await this.timeline(trx, scope, runId)
        .clearSelect()
        .select(sql<number | null>`max(seq)`.as('last'))
        .executeTakeFirstOrThrow();
      const upTo = q.upTo ?? last.last;
      if (upTo === null || q.seq > upTo) throw notFound();
      const all = (await this.fold(trx, scope, runId, upTo)).get(q.path) ?? [];
      const i = all.findIndex((v) => v.seq === q.seq);
      const current = all[i];
      if (!current) throw notFound();
      const previous = i > 0 ? (all[i - 1] ?? null) : null;
      const base = {
        path: q.path,
        upTo,
        pageSize: RUN_EVENT_PAGE_MAX,
        current,
        previous,
        version: i + 1,
        versionCount: all.length,
      };
      if (!previous)
        return { ...base, state: 'first_write', unavailable: null, identical: null, diff: null };
      const identical =
        current.sha256 !== null && previous.sha256 !== null && current.sha256 === previous.sha256;
      const unavailableAs = (
        reason: 'missing' | 'mismatch' | 'not_text' | 'too_large' | 'deleted',
      ) => ({
        ...base,
        state: 'unavailable' as const,
        unavailable: reason,
        identical,
        diff: null,
      });
      // ADR-0164: a deletion has no content to diff (Files written shows what it deleted).
      for (const v of [previous, current])
        if (v.status !== 'available') return unavailableAs(v.status);
      const ids = [previous.artifactId, current.artifactId].filter((x): x is string => !!x);
      // The same ownership and digest rule as the fold, re-applied to the bytes diffed here.
      const { rows: arts } = await sql<{
        id: string;
        sha: string;
        size: number;
        bytes: Buffer | null;
      }>`
        SELECT a.id, 'sha256:' || encode(sha256(a.bytes), 'hex') AS sha, octet_length(a.bytes) AS size,
               CASE WHEN octet_length(a.bytes) <= ${RUN_FILE_DIFF_SIDE_BYTES_MAX} THEN a.bytes END AS bytes
          FROM artifacts a
         WHERE a.tenant_id = ${scope.tenantId}::uuid AND a.run_id = ${runId}::uuid
           AND a.id = ANY(${ids}::uuid[])`.execute(trx);
      const texts: string[] = [];
      for (const v of [previous, current]) {
        const a = arts.find((x) => x.id === v.artifactId);
        if (!a) return unavailableAs('missing');
        if (a.sha !== v.sha256) return unavailableAs('mismatch');
        if (a.bytes === null) return unavailableAs('too_large');
        const text = utf8(a.bytes);
        if (text === null) return unavailableAs('not_text');
        texts.push(text);
      }
      const diff = lineDiff(texts[0] ?? '', texts[1] ?? '', {
        maxLines: RUN_FILE_DIFF_LINES_MAX,
        maxChars: RUN_FILE_DIFF_LINE_CHARS_MAX,
      });
      return { ...base, state: 'compared', unavailable: null, identical, diff };
    });
  }

  /**
   * ADR-0152: every committed write of each path as of `upTo`, oldest first, with availability
   * and the tested/published labels recomputed from the verified writes.
   */
  private async fold(
    trx: Trx,
    scope: TenantScope,
    runId: string,
    upTo: number,
  ): Promise<Map<string, In<typeof RunFileVersion>[]>> {
    const { rows } = await sql<{
      seq: number;
      position: number;
      created_at: Date;
      type: string;
      purpose: string | null;
      tool: string | null;
      path: string | null;
      sha256: string | null;
      previous: string | null;
      ev_bytes: string | null;
      revision: string | null;
      base_sha: string | null;
      outcome: string | null;
      pr_number: string | null;
      pr_url: string | null;
      art_id: string | null;
      art_sha: string | null;
      computed: string | null;
      size: number | null;
    }>`
        WITH ev AS (
          SELECT e.seq, e.created_at, e.type, e.payload,
                 (row_number() OVER (ORDER BY e.seq))::int AS position
            FROM run_events e
           WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.run_id = ${runId}::uuid
        )
        SELECT ev.seq, ev.position, ev.created_at, ev.type,
               ev.payload->>'tool' AS tool, ev.payload->>'path' AS path, ev.payload->>'purpose' AS purpose,
               ev.payload->>'sha256' AS sha256, ev.payload->>'bytes' AS ev_bytes,
               ev.payload->>'previous' AS previous,
               ev.payload->>'revision' AS revision, ev.payload->>'baseSha' AS base_sha,
               ev.payload->'report'->>'outcome' AS outcome,
               ev.payload->>'number' AS pr_number, ev.payload->>'url' AS pr_url,
               a.id AS art_id, a.sha256 AS art_sha,
               CASE WHEN a.id IS NULL THEN NULL ELSE 'sha256:' || encode(sha256(a.bytes), 'hex') END AS computed,
               octet_length(a.bytes) AS size
          FROM ev
          LEFT JOIN artifacts a
            ON ev.type = 'TOOL_SUCCEEDED'
           AND ev.payload->>'artifactId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
           AND a.id = (ev.payload->>'artifactId')::uuid
           AND a.tenant_id = ${scope.tenantId}::uuid
           AND a.run_id = ${runId}::uuid
         WHERE ev.seq <= ${upTo}
           AND ((ev.type = 'TOOL_SUCCEEDED' AND ev.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete'))
             OR (ev.type = 'SANDBOX_EXECUTED' AND ev.payload->>'purpose' = 'pre-publish verification')
             OR ev.type IN ('PR_OPENED', 'WORKSPACE_PREPARED')
             OR ev.position % ${RUN_EVENT_PAGE_MAX} = 0)
         ORDER BY ev.seq`.execute(trx);
    // ADR-0161: files the run started from (another attempt's) are part of every revision.
    const inherited = await trx
      .selectFrom('run_file_start_files')
      .select(['path', 'sha256', 'deleted'])
      .where('tenant_id', '=', scope.tenantId)
      .where('run_id', '=', runId)
      .orderBy('ordinal')
      .execute();
    // The `after` of each fixed page: the sequence of the event numbered start (1-based).
    const pageSeq = new Map<number, number>();
    for (const r of rows) if (r.position % RUN_EVENT_PAGE_MAX === 0) pageSeq.set(r.position, r.seq);
    const place = (r: { seq: number; position: number }): In<typeof RunEventPlace> => {
      const start = Math.floor((r.position - 1) / RUN_EVENT_PAGE_MAX) * RUN_EVENT_PAGE_MAX;
      return {
        seq: r.seq,
        position: r.position,
        pageAfter: start === 0 ? -1 : (pageSeq.get(start) ?? -1),
      };
    };
    type Version = In<typeof RunFileVersion>;
    const byPath = new Map<string, Version[]>();
    // The verified digest of each path's current version, as the timeline advances; null when
    // the current version cannot be verified (then no revision can be recomputed).
    const state = new Map<string, Version>();
    let base: string | null = null;
    const nat = (v: string | null) => (v !== null && /^[0-9]{1,15}$/.test(v) ? Number(v) : null);
    for (const r of rows) {
      if (r.type === 'WORKSPACE_PREPARED') {
        base ??= r.base_sha;
        continue;
      }
      if (r.type === 'TOOL_SUCCEEDED') {
        if (r.tool === 'workspace_delete') {
          // ADR-0164: a deletion is a version with no content (the absent state).
          if (typeof r.path !== 'string' || !r.path) continue;
          const v: Version = {
            seq: r.seq,
            place: place(r),
            tool: 'workspace_delete',
            recordedAt: new Date(r.created_at).toISOString(),
            sha256: null,
            status: 'deleted',
            previous: r.previous,
            artifactId: null,
            bytes: null,
            tested: null,
            published: null,
          };
          const list = byPath.get(r.path) ?? [];
          list.push(v);
          byPath.set(r.path, list);
          state.set(r.path, v);
          continue;
        }
        if (r.tool !== 'workspace_write' && r.tool !== 'workspace_edit') continue;
        if (typeof r.path !== 'string' || !r.path) continue;
        const status: Version['status'] = !r.art_id
          ? 'missing'
          : r.sha256 && r.art_sha === r.sha256 && r.computed === r.sha256
            ? 'available'
            : 'mismatch';
        const v: Version = {
          seq: r.seq,
          place: place(r),
          tool: r.tool === 'workspace_edit' ? 'workspace_edit' : 'workspace_write',
          recordedAt: new Date(r.created_at).toISOString(),
          sha256: r.sha256,
          status,
          artifactId: status === 'available' ? r.art_id : null,
          bytes: status === 'available' ? r.size : nat(r.ev_bytes),
          tested: null,
          published: null,
        };
        const list = byPath.get(r.path) ?? [];
        list.push(v);
        byPath.set(r.path, list);
        state.set(r.path, v);
        continue;
      }
      const report = r.type === 'SANDBOX_EXECUTED' && r.purpose === 'pre-publish verification';
      if (!report && r.type !== 'PR_OPENED') continue;
      // Label only when the recorded revision is exactly the state recomputed from the
      // verified writes recorded before this event.
      if (!base || !r.revision || (!state.size && !inherited.length)) continue;
      const current = [...state.values()];
      if (current.some((v) => v.status !== 'deleted' && (v.status !== 'available' || !v.sha256)))
        continue;
      // ADR-0164: a deleted path (inherited or the run's own) is part of the revision as absent.
      const digests = new Map([
        ...inherited.map((f): [string, string | null] => [f.path, f.deleted ? null : f.sha256]),
        ...[...state].map(([p, v]): [string, string | null] => [
          p,
          v.status === 'deleted' ? null : (v.sha256 ?? ''),
        ]),
      ]);
      if (revisionOf(base, digests) !== r.revision) continue;
      for (const v of current)
        if (report) v.tested = { seq: r.seq, place: place(r), outcome: r.outcome };
        else
          v.published = {
            seq: r.seq,
            place: place(r),
            number: nat(r.pr_number),
            url: r.pr_url,
          };
    }
    return byPath;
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
