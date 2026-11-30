import { sql, type RawBuilder } from 'kysely';
import type { SearchIdentifier, SearchResult, SearchSignal } from '@aicos/contracts';
import type { Severity, SignalKind, SignalStatus } from '@aicos/domain';
import { likeEscape, MATCH_TIERS, type MatchTier } from './ranking.js';

/** ADR-0149: what a signal search keeps to; every field is optional and part of the WHERE. */
export interface SignalFilter {
  companyId?: string | undefined;
  status?: SignalStatus | undefined;
  severity?: Severity | undefined;
  id?: string | undefined;
}

/** A signal row: the shared search columns plus what tells two occurrences apart. */
export interface SignalRow {
  id: string;
  title: string;
  company_id: string;
  company_name: string;
  project_id: string | null;
  project_name: string | null;
  application_id: string | null;
  application_name: string | null;
  ts: Date;
  ts_key: string;
  kind: SignalKind;
  severity: Severity;
  status: SignalStatus;
  closed_at: Date | null;
  task_id: string | null;
  previous_signal_id: string | null;
  recurred_as_id: string | null;
  change_records: number;
}

/**
 * ADR-0149: the tenant's signals with their company and, when assigned, their application and its
 * owning project, kept to the filter given. Joins use the composite `(tenant_id, id)` keys and the
 * tenant is stated explicitly; RLS applies on top. An unassigned signal keeps a null application
 * (it is never attributed to one). Only the reported title and structured fields are read; the
 * reported details are not searched.
 */
export function signalFrom(t: string, f: SignalFilter): RawBuilder<SignalRow> {
  return sql<SignalRow>`SELECT s.id, s.title, c.id AS company_id, c.name AS company_name,
          p.id AS project_id, p.name AS project_name,
          a.id AS application_id, a.name AS application_name,
          s.received_at AS ts, s.received_at::text AS ts_key,
          s.kind, s.severity, s.status, s.closed_at, s.task_id, s.previous_signal_id,
          (SELECT n.id FROM signals n
            WHERE n.tenant_id = s.tenant_id AND n.previous_signal_id = s.id LIMIT 1) AS recurred_as_id,
          (SELECT count(*)::int FROM change_records cr
            WHERE cr.tenant_id = s.tenant_id AND cr.signal_id = s.id) AS change_records
        FROM signals s
        JOIN companies c ON c.tenant_id = s.tenant_id AND c.id = s.company_id
        LEFT JOIN applications a ON a.tenant_id = s.tenant_id AND a.id = s.application_id
        LEFT JOIN projects p ON p.tenant_id = a.tenant_id AND p.id = a.owning_project_id
        WHERE s.tenant_id = ${t}
          ${f.companyId === undefined ? sql`` : sql`AND s.company_id = ${f.companyId}::uuid`}
          ${f.status === undefined ? sql`` : sql`AND s.status = ${f.status}`}
          ${f.severity === undefined ? sql`` : sql`AND s.severity = ${f.severity}`}
          ${f.id === undefined ? sql`` : sql`AND s.id = ${f.id}::uuid`}`;
}

/** A signal's title tier (`b` = a signalFrom row): exact → prefix → contains, literally. */
export function signalTier(q: string): RawBuilder<number> {
  const lit = likeEscape(q);
  return sql<number>`CASE WHEN lower(b.title) = lower(${q}) THEN 0
             WHEN b.title ILIKE ${`${lit}%`} ESCAPE '\\' THEN 1 ELSE 2 END`;
}

/** The title contains q, LIKE metacharacters literal. */
export function signalTextWhere(q: string): RawBuilder<boolean> {
  return sql<boolean>`b.title ILIKE ${`%${likeEscape(q)}%`} ESCAPE '\\'`;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

export function signalResult(
  r: SignalRow,
  match: MatchTier,
  identifier: SearchIdentifier | null,
): SearchResult {
  const signal: SearchSignal = {
    kind: r.kind,
    severity: r.severity,
    status: r.status,
    receivedAt: new Date(r.ts).toISOString(),
    closedAt: iso(r.closed_at),
    taskId: r.task_id,
    changeRecordCount: Number(r.change_records),
    previousSignalId: r.previous_signal_id,
    recurredAsId: r.recurred_as_id,
  };
  return {
    kind: 'signal',
    id: r.id,
    title: r.title,
    match,
    identifier,
    context: {
      companyId: r.company_id,
      companyName: r.company_name,
      projectId: r.project_id,
      projectName: r.project_name,
      applicationId: r.application_id,
      applicationName: r.application_name,
      repositoryId: null,
      repositoryName: null,
    },
    knowledge: null,
    requirement: null,
    pullRequest: null,
    taskMatch: null,
    capabilityRequest: null,
    run: null,
    planDraft: null,
    signal,
    issue: null,
    updatedAt: new Date(r.ts).toISOString(),
  };
}

export const tierMatch = (tier: number): MatchTier => MATCH_TIERS[tier] ?? 'contains';
