import { sql } from 'kysely';
import type { z } from 'zod';
import type { ReliabilitySummary } from '@aicos/contracts';
import { ATTESTATION_SUBJECTS, SEVERITIES, type Severity } from '@aicos/domain';
import type { Trx } from './mappers.js';

const WINDOW_DAYS = 30;
const zero = () => Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;

/**
 * Reliability metrics computed only from records (OPS-006): open incidents and vulnerabilities
 * by severity, MTTR over incidents closed in the window, change-failure rate (rolled back /
 * implemented) over changes implemented in the window, and overdue policy attestations. A rate
 * with a zero denominator is null ("n/a"), never 0.
 */
export async function reliability(trx: Trx): Promise<z.infer<typeof ReliabilitySummary>> {
  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  const open = await trx
    .selectFrom('signals')
    .select(['kind', 'severity', sql<number>`count(*)::int`.as('n')])
    .where('status', '=', 'open')
    .where('kind', 'in', ['incident', 'vulnerability'])
    .groupBy(['kind', 'severity'])
    .execute();
  const incidents = zero();
  const vulns = zero();
  for (const r of open) (r.kind === 'incident' ? incidents : vulns)[r.severity] = r.n;
  const untriaged = await trx
    .selectFrom('signals')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('status', '=', 'open')
    .where('application_id', 'is', null)
    .executeTakeFirstOrThrow();
  const mttr = await trx
    .selectFrom('signals')
    .select([
      sql<number>`count(*)::int`.as('n'),
      sql<number | null>`avg(extract(epoch FROM closed_at - received_at))::float8`.as('avg'),
    ])
    .where('kind', '=', 'incident')
    .where('status', '=', 'closed')
    .where('closed_at', '>=', since)
    .executeTakeFirstOrThrow();
  const changes = await trx
    .selectFrom('change_records')
    .select([
      sql<number>`count(*)::int`.as('implemented'),
      sql<number>`count(*) FILTER (WHERE status = 'rolled_back')::int`.as('rolled_back'),
    ])
    .where('implemented_at', '>=', since)
    .executeTakeFirstOrThrow();
  const companies = await trx
    .selectFrom('companies')
    .select(['id', 'name'])
    .orderBy('name')
    .execute();
  const att = await trx
    .selectFrom('policy_attestations')
    .select(['company_id', 'subject', sql<Date>`max(expires_at)`.as('expires')])
    .groupBy(['company_id', 'subject'])
    .execute();
  const now = Date.now();
  const overdue = [];
  for (const c of companies)
    for (const subject of ATTESTATION_SUBJECTS) {
      const a = att.find((x) => x.company_id === c.id && x.subject === subject);
      const expires = a ? new Date(a.expires) : null;
      if (!expires || expires.getTime() <= now)
        overdue.push({
          companyId: c.id,
          companyName: c.name,
          subject,
          lastExpiredAt: expires ? expires.toISOString() : null,
        });
    }
  return {
    windowDays: WINDOW_DAYS,
    openIncidentsBySeverity: incidents,
    openVulnerabilitiesBySeverity: vulns,
    untriagedSignals: untriaged.n,
    mttrSeconds: mttr.n > 0 && mttr.avg !== null ? Math.round(Number(mttr.avg)) : null,
    incidentsClosed: mttr.n,
    changeFailureRate: changes.implemented > 0 ? changes.rolled_back / changes.implemented : null,
    changesImplemented: changes.implemented,
    changesRolledBack: changes.rolled_back,
    overdueAttestations: overdue,
  };
}
