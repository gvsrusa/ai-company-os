import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ChangeRisk, ServiceOwnershipList, SignalDetail } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { personLabel } from '@/components/person';
import {
  changeStepAction,
  closeSignalAction,
  createChangeRecordAction,
  requestChangeApprovalAction,
  triageSignalAction,
} from '@/app/incident-actions';
import { api } from '@/server/api';
import { canCreateProjects, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Signal' };

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));

/**
 * One signal (OPS-004) and its remediation (OPS-005). The reported title and details are
 * untrusted: React renders them as text, never as markup, and they are never given to agents.
 */
export default async function SignalPage({
  params,
}: {
  params: Promise<{ tenantId: string; signalId: string }>;
}) {
  const { tenantId, signalId } = await params;
  const t = { tenantId };
  const [tenant, d, people] = await Promise.all([
    loadTenant(tenantId),
    api(SignalDetail, `/v1/signals/${encodeURIComponent(signalId)}`, t).then(must),
    loadPeople(tenantId),
  ]);
  const s = d.signal;
  const owners = must(
    await api(
      ServiceOwnershipList,
      `/v1/companies/${encodeURIComponent(s.companyId)}/service-ownership`,
      t,
    ),
  ).items;
  const write = canCreateProjects(tenant.role);
  const open = s.status === 'open';
  const verified = d.changeRecords.filter((c) => c.status === 'verified');
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/c/${s.companyId}/incidents`}>Incidents</Link>
      </p>
      <h1>
        {label(s.kind)}: {s.title}
      </h1>
      <dl className="kv">
        <dt>Severity</dt>
        <dd>
          <span className={`tag tag-${s.severity}`}>{s.severity}</span>
        </dd>
        <dt>Status</dt>
        <dd>
          {label(s.status)}
          {s.closedAt && ` ${when(s.closedAt)} by ${personLabel(s.closedBy ?? '', people)}`}
          {s.resolution && `: ${s.resolution}`}
        </dd>
        <dt>Received</dt>
        <dd>
          {when(s.receivedAt)} via{' '}
          {s.origin === 'webhook'
            ? 'signed webhook'
            : s.origin === 'github_dependabot'
              ? 'GitHub Dependabot'
              : `report by ${personLabel(s.reportedBy, people)}`}
          {s.externalId && (
            <>
              {' '}
              (<code>{s.externalId}</code>)
            </>
          )}
        </dd>
        <dt>Application</dt>
        <dd>
          {s.applicationId ? (
            <Link href={`/t/${tenantId}/a/${s.applicationId}`}>
              {owners.find((o) => o.applicationId === s.applicationId)?.applicationName ??
                s.applicationId}
            </Link>
          ) : (
            'Unassigned: waiting for triage'
          )}
        </dd>
        <dt>Remediation task</dt>
        <dd>
          {s.taskId ? (
            <Link href={`/t/${tenantId}/task/${s.taskId}`}>Open task</Link>
          ) : (
            'None (below the threshold or no application)'
          )}
        </dd>
        {s.url && (
          <>
            <dt>Source link</dt>
            <dd>
              <a href={s.url} rel="noreferrer noopener nofollow">
                {s.url}
              </a>
            </dd>
          </>
        )}
      </dl>
      <section className="section" aria-labelledby="details-h">
        <h2 id="details-h">Reported details</h2>
        <p className="hint">Text from the reporter, shown as received.</p>
        {s.details ? <pre className="code">{s.details}</pre> : <p className="empty">None.</p>}
      </section>

      {write && open && !s.applicationId && (
        <section className="section" aria-labelledby="triage-h">
          <h2 id="triage-h">Triage</h2>
          <ActionForm
            id="triage"
            action={triageSignalAction.bind(null, tenantId, s.id, s.version)}
            submit="Assign application"
            pending="Assigning…"
            fields={[
              {
                kind: 'select',
                name: 'applicationId',
                label: 'Application',
                options: owners.map((o) => ({ value: o.applicationId, label: o.applicationName })),
              },
            ]}
          />
        </section>
      )}

      <section className="section" aria-labelledby="changes-h">
        <h2 id="changes-h">Change records</h2>
        {d.changeRecords.length === 0 ? (
          <p className="empty">No change records yet.</p>
        ) : (
          d.changeRecords.map((c) => (
            <article key={c.id} className="card">
              <h3>
                {c.summary} <span className="tag">{label(c.status)}</span>{' '}
                <span className="tag">{c.risk} risk</span>
              </h3>
              <dl className="kv">
                <dt>Rollback plan</dt>
                <dd>{c.rollbackPlan}</dd>
                <dt>Verification plan</dt>
                <dd>{c.verificationPlan}</dd>
                <dt>Author</dt>
                <dd>{personLabel(c.createdBy, people)}</dd>
                {c.approvedBy && (
                  <>
                    <dt>Approved</dt>
                    <dd>
                      {personLabel(c.approvedBy, people)}
                      {c.approvalRequestId && (
                        <>
                          {' '}
                          (
                          <Link href={`/t/${tenantId}/approvals/${c.approvalRequestId}`}>
                            approval request
                          </Link>
                          )
                        </>
                      )}
                    </dd>
                  </>
                )}
                {c.verifiedAt && (
                  <>
                    <dt>Verified</dt>
                    <dd>
                      {when(c.verifiedAt)}, {c.evidenceIds.length} evidence record(s)
                    </dd>
                  </>
                )}
                {c.rollbackReason && (
                  <>
                    <dt>Rolled back</dt>
                    <dd>
                      {c.rollbackReason}
                      {c.rollbackDeploymentId && (
                        <>
                          {' '}
                          (
                          <Link href={`/t/${tenantId}/d/${c.rollbackDeploymentId}`}>
                            deployment
                          </Link>
                          )
                        </>
                      )}
                    </dd>
                  </>
                )}
              </dl>
              {write && c.status === 'draft' && c.risk !== 'high' && (
                <ActionForm
                  id={`approve-${c.id}`}
                  action={changeStepAction.bind(null, tenantId, s.id, c.id, 'approve', c.version)}
                  submit="Approve change"
                  pending="Approving…"
                  fields={[]}
                />
              )}
              {write && c.status === 'draft' && c.risk === 'high' && (
                <ActionForm
                  id={`ask-${c.id}`}
                  action={requestChangeApprovalAction.bind(null, tenantId, s.companyId, c.id)}
                  idempotencyKey={randomUUID()}
                  submit="Ask for approval"
                  pending="Asking…"
                  fields={[
                    {
                      kind: 'textarea',
                      name: 'reason',
                      label: 'Why this high-risk change is needed',
                      maxLength: 2000,
                    },
                  ]}
                />
              )}
              {write && c.status === 'approved' && (
                <ActionForm
                  id={`impl-${c.id}`}
                  action={changeStepAction.bind(null, tenantId, s.id, c.id, 'implement', c.version)}
                  submit="Mark implemented"
                  pending="Saving…"
                  fields={[]}
                />
              )}
              {write && c.status === 'implemented' && (
                <ActionForm
                  id={`verify-${c.id}`}
                  action={changeStepAction.bind(null, tenantId, s.id, c.id, 'verify', c.version)}
                  submit="Record verification"
                  pending="Recording…"
                  fields={[
                    {
                      kind: 'textarea',
                      name: 'summary',
                      label: 'What you observed',
                      maxLength: 2000,
                    },
                    {
                      kind: 'text',
                      name: 'artifactUri',
                      label: 'Evidence link (optional)',
                      maxLength: 500,
                    },
                  ]}
                />
              )}
              {write && (c.status === 'implemented' || c.status === 'verified') && (
                <details>
                  <summary>Roll back</summary>
                  <ActionForm
                    id={`rb-${c.id}`}
                    action={changeStepAction.bind(
                      null,
                      tenantId,
                      s.id,
                      c.id,
                      'rollback',
                      c.version,
                    )}
                    submit="Record rollback"
                    pending="Recording…"
                    fields={[
                      { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                      {
                        kind: 'text',
                        name: 'deploymentId',
                        label: 'Rollback deployment id (when a deployment carried it out)',
                        maxLength: 36,
                      },
                    ]}
                  />
                </details>
              )}
            </article>
          ))
        )}
        {write && open && s.taskId && (
          <>
            <h3>New change record</h3>
            <ActionForm
              id="change"
              action={createChangeRecordAction.bind(null, tenantId, s.taskId, s.id)}
              idempotencyKey={randomUUID()}
              submit="Create change record"
              pending="Creating…"
              fields={[
                { kind: 'text', name: 'summary', label: 'Change', required: true, maxLength: 2000 },
                { kind: 'textarea', name: 'rollbackPlan', label: 'Rollback plan', maxLength: 5000 },
                {
                  kind: 'textarea',
                  name: 'verificationPlan',
                  label: 'Verification plan',
                  maxLength: 5000,
                },
                {
                  kind: 'select',
                  name: 'risk',
                  label: 'Risk (high needs an approved change.implement request)',
                  options: ChangeRisk.options.map((r) => ({ value: r, label: cap(r) })),
                },
              ]}
            />
          </>
        )}
      </section>

      {write && open && (
        <section className="section" aria-labelledby="close-h">
          <h2 id="close-h">Close</h2>
          {s.kind === 'incident' && verified.length === 0 ? (
            <p className="hint">
              An incident closes with a verified change record that has evidence. None yet.
            </p>
          ) : (
            <ActionForm
              id="close"
              action={closeSignalAction.bind(null, tenantId, s.id, s.version)}
              submit="Close signal"
              pending="Closing…"
              fields={[
                { kind: 'textarea', name: 'resolution', label: 'Resolution', maxLength: 2000 },
                {
                  kind: 'select',
                  name: 'changeRecordId',
                  label: 'Verified change record',
                  options: [
                    ...(s.kind === 'incident' ? [] : [{ value: '', label: 'None' }]),
                    ...verified.map((c) => ({ value: c.id, label: c.summary })),
                  ],
                },
              ]}
            />
          )}
        </section>
      )}
    </>
  );
}
