import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';
import { can, type Action } from '@aicos/authz';
import type { SearchKind, SearchPage, SearchQuery, SearchResult } from '@aicos/contracts';
import { SEARCH_KINDS } from '@aicos/contracts';
import { DomainError, isUuid, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { CURSORS, DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { actionDef } from '../approvals/actions.js';
import { byRelevance, likeEscape, MATCH_TIERS, matchTier, type MatchTier } from './ranking.js';

type Trx = Transaction<Schema>;

/** With no `kind`, no kind contributes more than this many results (ADR-0052). */
export const PER_KIND_CAP = 5;
/** Deepest offset a `kind` cursor may reach; past it, refine the query instead. */
export const MAX_OFFSET = 100;
/** Approval titles exist only in code; only this many newest requests are scanned. */
export const APPROVAL_SCAN = 200;

/** The read each kind's own page requires (the same actions its routes declare). */
const KIND_ACTION: Record<SearchKind, Action> = {
  company: 'company.read',
  project: 'project.read',
  objective: 'company.read',
  task: 'project.read',
  application: 'catalog.read',
  interface: 'catalog.read',
  approval: 'approval.read',
  deployment: 'catalog.read',
};

interface Row {
  id: string;
  title: string;
  company_id: string | null;
  company_name: string | null;
  project_id: string | null;
  project_name: string | null;
  application_id: string | null;
  application_name: string | null;
  ts: Date;
}

/**
 * One SELECT per kind yielding the `Row` columns. Each joins its context through the composite
 * `(tenant_id, id)` keys and states the tenant explicitly; RLS applies on top (ADR-0052).
 */
function base(kind: Exclude<SearchKind, 'approval'>, t: string): RawBuilder<Row> {
  switch (kind) {
    case 'company':
      return sql`SELECT c.id, c.name AS title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name, c.updated_at AS ts
        FROM companies c WHERE c.tenant_id = ${t}`;
    case 'project':
      return sql`SELECT p.id, p.name AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name, p.updated_at AS ts
        FROM projects p JOIN companies c ON c.tenant_id = p.tenant_id AND c.id = p.company_id
        WHERE p.tenant_id = ${t}`;
    case 'objective':
      return sql`SELECT o.id, o.title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name, o.updated_at AS ts
        FROM objectives o JOIN companies c ON c.tenant_id = o.tenant_id AND c.id = o.company_id
        WHERE o.tenant_id = ${t}`;
    case 'task':
      return sql`SELECT k.id, k.title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          NULL::uuid AS application_id, NULL::text AS application_name, k.updated_at AS ts
        FROM tasks k
        JOIN projects p ON p.tenant_id = k.tenant_id AND p.id = k.project_id
        JOIN companies c ON c.tenant_id = k.tenant_id AND c.id = k.company_id
        WHERE k.tenant_id = ${t}`;
    case 'application':
      return sql`SELECT a.id, a.name AS title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name, a.updated_at AS ts
        FROM applications a
        JOIN companies c ON c.tenant_id = a.tenant_id AND c.id = a.company_id
        LEFT JOIN projects p ON p.tenant_id = a.tenant_id AND p.id = a.owning_project_id
        WHERE a.tenant_id = ${t}`;
    case 'interface':
      return sql`SELECT i.id, i.name AS title, c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          a.id AS application_id, a.name AS application_name, i.created_at AS ts
        FROM interfaces i
        JOIN applications a ON a.tenant_id = i.tenant_id AND a.id = i.application_id
        JOIN companies c ON c.tenant_id = i.tenant_id AND c.id = i.company_id
        WHERE i.tenant_id = ${t}`;
    case 'deployment':
      return sql`SELECT d.id,
          a.name || ' · ' || d.environment || ' · ' || left(d.revision, 7) AS title,
          c.id AS company_id, c.name AS company_name,
          NULL::uuid AS project_id, NULL::text AS project_name,
          a.id AS application_id, a.name AS application_name, d.updated_at AS ts
        FROM deployments d
        JOIN applications a ON a.tenant_id = d.tenant_id AND a.id = d.application_id
        JOIN companies c ON c.tenant_id = d.tenant_id AND c.id = d.company_id
        WHERE d.tenant_id = ${t}`;
  }
}

function result(kind: SearchKind, r: Row, match: MatchTier): SearchResult {
  return {
    kind,
    id: r.id,
    title: r.title,
    match,
    context: {
      companyId: r.company_id,
      companyName: r.company_name,
      projectId: r.project_id,
      projectName: r.project_name,
      applicationId: r.application_id,
      applicationName: r.application_name,
    },
    updatedAt: r.ts.toISOString(),
  };
}

/**
 * Tenant-wide lookup of work records for the command palette (ADR-0052): exact id, or name/title
 * text ranked exact → prefix → contains, then most recent. Runs as the caller under RLS.
 */
@Injectable()
export class SearchService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(CURSORS) private readonly cursors: CursorCodec,
  ) {}

  async search(scope: TenantScope, role: Role, input: SearchQuery): Promise<SearchPage> {
    const q = input.q;
    if (input.cursor && !input.kind)
      throw new DomainError('validation_failed', 'Paging needs a kind.', {
        errors: [{ path: 'cursor', message: 'requires kind' }],
      });
    const cursorScope = `search:${scope.tenantId}:${input.kind}:${q.toLowerCase()}`;
    const offset = input.cursor ? this.offsetOf(cursorScope, input.cursor) : 0;
    const kinds = (input.kind ? [input.kind] : SEARCH_KINDS).filter((k) =>
      can(role, KIND_ACTION[k]),
    );
    const id = isUuid(q) ? q.toLowerCase() : null;
    // One more than the page so we know whether another page exists.
    const take = input.kind ? input.limit + 1 : Math.min(input.limit, PER_KIND_CAP);

    const found = await withTenantTx(this.db, scope, async (trx) => {
      // Bounded: a search statement is cut off instead of holding a pooled connection.
      await sql`SET LOCAL statement_timeout = '2s'`.execute(trx);
      const all: SearchResult[] = [];
      for (const kind of kinds)
        all.push(
          ...(kind === 'approval'
            ? await this.approvals(trx, scope.tenantId, q, id, take, offset)
            : await this.records(trx, kind, scope.tenantId, q, id, take, offset)),
        );
      return all;
    });

    const ordered = found
      .map((r) => ({ r, k: { id: r.id, match: r.match, updatedAt: new Date(r.updatedAt) } }))
      .sort((a, b) => byRelevance(a.k, b.k))
      .map((x) => x.r);
    const items = ordered.slice(0, input.limit);
    const more = input.kind !== undefined && ordered.length > input.limit;
    const next = offset + input.limit;
    return {
      items,
      nextCursor: more && next < MAX_OFFSET ? this.cursorFor(cursorScope, next) : null,
    };
  }

  private async records(
    trx: Trx,
    kind: Exclude<SearchKind, 'approval'>,
    tenantId: string,
    q: string,
    id: string | null,
    take: number,
    offset: number,
  ): Promise<SearchResult[]> {
    const from = base(kind, tenantId);
    if (id) {
      if (offset > 0) return [];
      const { rows } = await sql<Row>`SELECT * FROM (${from}) b WHERE b.id = ${id}`.execute(trx);
      return rows.map((r) => result(kind, r, 'exact'));
    }
    const lit = likeEscape(q);
    const { rows } = await sql<Row & { tier: number }>`
      SELECT b.*, CASE WHEN lower(b.title) = lower(${q}) THEN 0
                       WHEN b.title ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1 ELSE 2 END AS tier
      FROM (${from}) b
      WHERE b.title ILIKE ${`%${lit}%`} ESCAPE '\\'
      ORDER BY tier, b.ts DESC, b.id DESC
      LIMIT ${take} OFFSET ${offset}`.execute(trx);
    return rows.map((r) => result(kind, r, MATCH_TIERS[r.tier] ?? 'contains'));
  }

  /** Approval titles are derived in code from the stored target, so match them here. */
  private async approvals(
    trx: Trx,
    tenantId: string,
    q: string,
    id: string | null,
    take: number,
    offset: number,
  ): Promise<SearchResult[]> {
    let query = trx
      .selectFrom('approval_requests as r')
      .innerJoin('companies as c', (j) =>
        j.onRef('c.tenant_id', '=', 'r.tenant_id').onRef('c.id', '=', 'r.company_id'),
      )
      .select(['r.id', 'r.action', 'r.target', 'r.updated_at', 'c.id as cid', 'c.name as cname'])
      .where('r.tenant_id', '=', tenantId);
    if (id) {
      if (offset > 0) return [];
      query = query.where('r.id', '=', id);
    }
    const rows = await query
      .orderBy('r.created_at', 'desc')
      .orderBy('r.id', 'desc')
      .limit(APPROVAL_SCAN)
      .execute();
    const out: SearchResult[] = [];
    for (const r of rows) {
      const title = actionDef(r.action)?.title(r.target) ?? r.action;
      const match = id ? 'exact' : matchTier(title, q);
      if (!match) continue;
      out.push(
        result(
          'approval',
          {
            id: r.id,
            title,
            company_id: r.cid,
            company_name: r.cname,
            project_id: null,
            project_name: null,
            application_id: null,
            application_name: null,
            ts: r.updated_at,
          },
          match,
        ),
      );
    }
    return out
      .sort((a, b) =>
        byRelevance(
          { id: a.id, match: a.match, updatedAt: new Date(a.updatedAt) },
          { id: b.id, match: b.match, updatedAt: new Date(b.updatedAt) },
        ),
      )
      .slice(offset, offset + take);
  }

  // The cursor is an HMAC-bound offset into one kind's ranked list, tied to the tenant, kind and
  // query text so it cannot be replayed against another search (CursorCodec, SAD §8.3).
  private cursorFor(scope: string, offset: number): string {
    return this.cursors.encode(scope, { ts: 'offset', id: String(offset) });
  }

  private offsetOf(scope: string, cursor: string): number {
    const pos = this.cursors.decode(scope, cursor);
    const n = Number(pos.id);
    if (pos.ts !== 'offset' || !Number.isInteger(n) || n < 0 || n >= MAX_OFFSET)
      throw new DomainError('invalid_cursor', 'The pagination cursor is invalid.');
    return n;
  }
}
