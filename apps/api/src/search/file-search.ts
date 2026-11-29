import { sql, type Transaction } from 'kysely';
import {
  RUN_EVENT_PAGE_MAX,
  type FILE_SEARCH_LAST,
  type FileWriteSearchResult,
} from '@aicos/contracts';
import { DomainError, isUuid, type RunOutcome, type RunState } from '@aicos/domain';
import type { DB as Schema } from '@aicos/database';
import { likeEscape } from './ranking.js';

type Trx = Transaction<Schema>;
type FileSearchLast = (typeof FILE_SEARCH_LAST)[number];

/** ADR-0157: a Files written finder keyset position, as sealed by the cursor codec. */
export interface FileKey {
  tier: number;
  ts: string;
  run: string;
  path: string;
}

export function fileKeyOf(v: unknown): FileKey {
  const o = v as { v?: unknown; tier?: unknown; ts?: unknown; run?: unknown; path?: unknown };
  if (
    typeof o !== 'object' ||
    o === null ||
    o.v !== 1 ||
    !Number.isInteger(o.tier) ||
    (o.tier as number) < 0 ||
    (o.tier as number) > 2 ||
    typeof o.ts !== 'string' ||
    Number.isNaN(Date.parse(o.ts)) ||
    typeof o.run !== 'string' ||
    !isUuid(o.run) ||
    typeof o.path !== 'string'
  )
    throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
  return { tier: o.tier as number, ts: o.ts, run: o.run, path: o.path };
}

interface Row {
  run_id: string;
  path: string;
  seq: number;
  writes: number;
  deletes: number;
  tier: number;
  ts: Date;
  ts_key: string;
  tool: string;
  state: RunState;
  outcome: RunOutcome | null;
  task_id: string;
  task_title: string;
  project_id: string;
  project_name: string;
  company_id: string;
  company_name: string;
  repo_id: string | null;
  repo_name: string | null;
  position: number;
  page_after: number;
}

const MATCH = ['path', 'basename', 'suffix'] as const;
const UUID_RE = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

/**
 * ADR-0157: one row per run and recorded path matching `q` literally, from successful
 * `workspace_write` / `workspace_edit` events only (their `path` and `tool` are the only payload
 * fields read: no content, arguments, previews or other tools' literals). Every match is a path
 * suffix, found through the reversed-path index; tiers: exact path, exact basename, other suffix.
 * The project or repository scope is in the WHERE before ranking and the keyset; ties order by
 * the latest matching write's time (newest first), run id, then path. Each row's event place is
 * computed for the returned page only.
 *
 * ADR-0173: successful `workspace_delete` events are operations too. A run's operations on a
 * path are folded by event sequence to the latest one before `last` is applied (`written`: the
 * latest is a write or an edit; `deleted`: it is a delete), so a delete then a recreate is
 * present and a write then a delete is absent; a refusal (TOOL_FAILED) is never read. The row's
 * time and inspector place are the latest operation's.
 */
export async function fileWriteRows(
  trx: Trx,
  tenantId: string,
  input: {
    q: string;
    projectId?: string | undefined;
    repositoryId?: string | undefined;
    last?: FileSearchLast | undefined;
    limit: number;
  },
  after: FileKey | null,
): Promise<Row[]> {
  const q = input.q;
  // Code points reversed, as PostgreSQL's reverse() reverses characters.
  const pattern = `${likeEscape([...q].reverse().join(''))}%`;
  const basename = !q.includes('/');
  const { rows } = await sql<Row>`
    WITH w AS (
      SELECT e.run_id, e.payload->>'path' AS path, max(e.seq) AS seq,
             (count(*) FILTER (WHERE e.payload->>'tool' <> 'workspace_delete'))::int AS writes,
             (count(*) FILTER (WHERE e.payload->>'tool' = 'workspace_delete'))::int AS deletes
        FROM run_events e
       WHERE e.tenant_id = ${tenantId}::uuid
         AND e.type = 'TOOL_SUCCEEDED'
         AND e.payload->>'tool' IN ('workspace_write', 'workspace_edit', 'workspace_delete')
         AND reverse(e.payload->>'path') LIKE ${pattern}
       GROUP BY e.run_id, e.payload->>'path'
    ), x AS (
      SELECT w.run_id, w.path, w.seq, w.writes, w.deletes,
             CASE WHEN w.path = ${q} THEN 0
                  WHEN ${basename} AND right(w.path, ${[...q].length + 1}) = ${`/${q}`} THEN 1
                  ELSE 2 END AS tier,
             le.created_at AS ts, le.payload->>'tool' AS tool,
             r.state, r.outcome, k.id AS task_id, k.title AS task_title,
             p.id AS project_id, p.name AS project_name, c.id AS company_id, c.name AS company_name,
             g.id AS repo_id, g.owner_name || '/' || g.repo_name AS repo_name
        FROM w
        JOIN run_events le ON le.tenant_id = ${tenantId}::uuid AND le.run_id = w.run_id AND le.seq = w.seq
        JOIN agent_runs r ON r.tenant_id = ${tenantId}::uuid AND r.id = w.run_id
        JOIN tasks k ON k.tenant_id = r.tenant_id AND k.id = r.task_id
        JOIN projects p ON p.tenant_id = r.tenant_id AND p.id = r.project_id
        JOIN companies c ON c.tenant_id = r.tenant_id AND c.id = r.company_id
        LEFT JOIN repositories g ON g.tenant_id = r.tenant_id
         AND g.id = CASE WHEN r.test_profile->>'repositoryId' ~* ${UUID_RE}
                         THEN (r.test_profile->>'repositoryId')::uuid ELSE k.repository_id END
       WHERE true
         ${
           input.last === 'deleted'
             ? sql`AND le.payload->>'tool' = 'workspace_delete'`
             : input.last === 'written'
               ? sql`AND le.payload->>'tool' <> 'workspace_delete'`
               : sql``
         }
         ${input.projectId === undefined ? sql`` : sql`AND r.project_id = ${input.projectId}::uuid`}
         ${input.repositoryId === undefined ? sql`` : sql`AND g.id = ${input.repositoryId}::uuid`}
    ), page AS (
      SELECT x.*, x.ts::text AS ts_key FROM x
       WHERE ${
         after
           ? sql`(x.tier > ${after.tier} OR (x.tier = ${after.tier} AND (x.ts < ${after.ts}::timestamptz
                 OR (x.ts = ${after.ts}::timestamptz AND (x.run_id < ${after.run}::uuid
                   OR (x.run_id = ${after.run}::uuid AND x.path COLLATE "C" > ${after.path} COLLATE "C"))))))`
           : sql`true`
       }
       ORDER BY x.tier, x.ts DESC, x.run_id DESC, x.path COLLATE "C"
       LIMIT ${input.limit + 1}
    )
    SELECT page.*, pos.position,
           CASE WHEN (pos.position - 1) / ${RUN_EVENT_PAGE_MAX} = 0 THEN -1
                ELSE coalesce(pa.seq, -1) END AS page_after
      FROM page
      CROSS JOIN LATERAL (
        SELECT count(*)::int AS position FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = page.run_id AND e.seq <= page.seq) pos
      LEFT JOIN LATERAL (
        SELECT e.seq FROM run_events e
         WHERE e.tenant_id = ${tenantId}::uuid AND e.run_id = page.run_id
         ORDER BY e.seq
         OFFSET greatest(((pos.position - 1) / ${RUN_EVENT_PAGE_MAX}) * ${RUN_EVENT_PAGE_MAX} - 1, 0)
         LIMIT 1) pa ON true
     ORDER BY page.tier, page.ts DESC, page.run_id DESC, page.path COLLATE "C"`.execute(trx);
  return rows;
}

export function fileWriteResult(r: Row): FileWriteSearchResult {
  return {
    runId: r.run_id,
    path: r.path,
    match: MATCH[r.tier] ?? 'suffix',
    taskId: r.task_id,
    taskTitle: r.task_title,
    projectId: r.project_id,
    projectName: r.project_name,
    companyId: r.company_id,
    companyName: r.company_name,
    repository: r.repo_id && r.repo_name ? { id: r.repo_id, name: r.repo_name } : null,
    state: r.state,
    outcome: r.outcome,
    writes: r.writes,
    deletes: r.deletes,
    present: r.tool !== 'workspace_delete',
    latest: {
      seq: r.seq,
      tool:
        r.tool === 'workspace_delete'
          ? 'workspace_delete'
          : r.tool === 'workspace_edit'
            ? 'workspace_edit'
            : 'workspace_write',
      recordedAt: new Date(r.ts).toISOString(),
      place: { seq: r.seq, position: r.position, pageAfter: r.page_after },
    },
  };
}
