import { createHash } from 'node:crypto';
import type { Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type { ChangeRecord, Signal } from '@aicos/contracts';
import { DEFAULT_SEVERITY_THRESHOLD, DomainError, type Severity } from '@aicos/domain';
import type { ChangeRecordsTable, DB as Schema, SignalsTable } from '@aicos/database';

type In<T extends z.ZodType> = z.infer<T>;
export type Trx = Transaction<Schema>;
export type SignalRow = Selectable<SignalsTable>;
export type ChangeRow = Selectable<ChangeRecordsTable>;

export const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
export const stale = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const toSignal = (s: SignalRow): In<typeof Signal> => ({
  id: s.id,
  companyId: s.company_id,
  kind: s.kind,
  origin: s.origin,
  sourceId: s.source_id,
  repositoryId: s.repository_id,
  externalId: s.external_id,
  severity: s.severity,
  applicationId: s.application_id,
  environment: s.environment,
  title: s.title,
  details: s.details,
  url: s.url,
  receivedAt: s.received_at.toISOString(),
  status: s.status,
  taskId: s.task_id,
  reportedBy: s.reported_by,
  closedAt: iso(s.closed_at),
  closedBy: s.closed_by,
  resolution: s.resolution,
  closingChangeRecordId: s.closing_change_record_id,
  previousSignalId: s.previous_signal_id,
  version: s.version,
});

export const toChange = (r: ChangeRow, evidenceIds: string[]): In<typeof ChangeRecord> => ({
  id: r.id,
  companyId: r.company_id,
  taskId: r.task_id,
  signalId: r.signal_id,
  summary: r.summary,
  rollbackPlan: r.rollback_plan,
  risk: r.risk,
  verificationPlan: r.verification_plan,
  status: r.status,
  approvalRequestId: r.approval_request_id,
  approvedBy: r.approved_by,
  approvedAt: iso(r.approved_at),
  implementedBy: r.implemented_by,
  implementedAt: iso(r.implemented_at),
  verifiedBy: r.verified_by,
  verifiedAt: iso(r.verified_at),
  rolledBackBy: r.rolled_back_by,
  rolledBackAt: iso(r.rolled_back_at),
  rollbackReason: r.rollback_reason,
  rollbackDeploymentId: r.rollback_deployment_id,
  evidenceIds,
  createdBy: r.created_by,
  version: r.version,
  createdAt: r.created_at.toISOString(),
});

/** The digest an approval of a high-risk change binds: its task, summary and both plans. */
export function changeContentSha(r: {
  task_id: string;
  summary: string;
  rollback_plan: string;
  verification_plan: string;
}): string {
  const h = createHash('sha256');
  for (const part of [r.task_id, r.summary, r.rollback_plan, r.verification_plan])
    h.update(part, 'utf8').update('\u0000');
  return `sha256:${h.digest('hex')}`;
}

/** The company's threshold for creating remediation tasks (default `high`). */
export async function severityThreshold(trx: Trx, companyId: string): Promise<Severity> {
  const s = await trx
    .selectFrom('operations_settings')
    .select('severity_threshold')
    .where('company_id', '=', companyId)
    .executeTakeFirst();
  return s?.severity_threshold ?? DEFAULT_SEVERITY_THRESHOLD;
}

export async function evidenceFor(trx: Trx, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  if (ids.length === 0) return out;
  const rows = await trx
    .selectFrom('evidence_records')
    .select(['id', 'subject_id'])
    .where('subject_type', '=', 'change_record')
    .where('subject_id', 'in', ids)
    .orderBy('observed_at')
    .execute();
  for (const r of rows) out.set(r.subject_id, [...(out.get(r.subject_id) ?? []), r.id]);
  return out;
}
