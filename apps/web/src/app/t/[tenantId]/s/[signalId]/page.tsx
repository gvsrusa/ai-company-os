import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ChangeRisk, Company, ServiceOwnershipList, SignalDetail } from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Badge } from '@/components/ui/badge';
import { ActionForm } from '@/components/action-form';
import { personLabel } from '@/components/person';
import { RailPlace } from '@/components/rail';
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

/** Page title (WCAG 2.4.2): the signal's title; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; signalId: string }>;
}): Promise<Metadata> {
  const { tenantId, signalId } = await params;
  // ponytail: a second read of the signal per request; share it with the page if it shows up in
  // timings.
  const r = await api(SignalDetail, `/v1/signals/${encodeURIComponent(signalId)}`, { tenantId });
  return { title: r.ok ? r.data.signal.title : 'Signal' };
}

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
  // Only the breadcrumb needs the company's name; the page still renders without it.
  const company = await api(Company, `/v1/companies/${encodeURIComponent(s.companyId)}`, t);
  const write = canCreateProjects(tenant.role);
  const open = s.status === 'open';
  const verified = d.changeRecords.filter((c) => c.status === 'verified');
  const title = `${label(s.kind)}: ${s.title}`;
  const companyHref = `/t/${tenantId}/c/${s.companyId}`;
  const closable = !(s.kind === 'incident' && verified.length === 0);
  return (
    <>
      <RailPlace companyId={s.companyId} label="Incidents" section="incidents" />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={companyHref}>{company.ok ? company.data.name : 'Company'}</Link> ›{' '}
        <Link href={`${companyHref}/incidents`}>Incidents</Link> › <span>{title}</span>
      </nav>
      <PageHead
        title={title}
        meta={<StatusBadge status={s.status} text={label(s.status)} />}
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write &&
          open &&
          closable && (
            <FormOverlay
              trigger="Close signal"
              variant={s.applicationId ? 'default' : 'outline'}
              title="Close signal"
              description={`“${s.title}” is closed with the resolution you record.`}
            >
              <ActionForm
                id="close"
                action={closeSignalAction.bind(null, tenantId, s.id, s.version)}
                submit="Close signal"
                pending="Closing…"
                confirm={{
                  title: 'Close this signal?',
                  description: `“${s.title}” is closed with this resolution. This cannot be undone.`,
                  action: 'Close signal',
                }}
                cancelLabel="Keep open"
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
            </FormOverlay>
          )
        }
      />

      {write && open && !closable && (
        <p className="notice">
          An incident closes with a verified change record that has evidence. None yet.
        </p>
      )}

      {write && open && !s.applicationId && (
        <section
          aria-labelledby="triage-h"
          className="mb-5 grid gap-3 border-l-2 border-border-strong py-1 pl-4"
        >
          <h2 id="triage-h" className="m-0 text-sm font-medium">
            Triage
          </h2>
          {owners.length === 0 ? (
            <p className="m-0 text-muted-foreground">
              No applications are registered in this company.{' '}
              <Link href={`${companyHref}/portfolio`}>Register one in Portfolio</Link>.
            </p>
          ) : (
            <div className="max-w-xl">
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
                    options: owners.map((o) => ({
                      value: o.applicationId,
                      label: o.applicationName,
                    })),
                  },
                ]}
              />
            </div>
          )}
        </section>
      )}

      <div className="grid gap-5">
        <Section id="facts-h" title="Details">
          <dl className="kv px-4 py-3">
            <dt>Severity</dt>
            <dd>
              {/* Severity borrows the status tones: critical/high read as bad, medium as caution. */}
              <StatusBadge
                status={
                  s.severity === 'critical' || s.severity === 'high'
                    ? 'failed'
                    : s.severity === 'medium'
                      ? 'pending'
                      : s.severity
                }
                text={label(s.severity)}
              />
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
                  (<Mono>{s.externalId}</Mono>)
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
            <dt>Environment</dt>
            <dd>{s.environment ? cap(s.environment) : 'Not reported'}</dd>
            <dt>Remediation task</dt>
            <dd>
              {s.taskId ? (
                <Link href={`/t/${tenantId}/task/${s.taskId}`}>Open task</Link>
              ) : (
                'None (below the threshold or no application)'
              )}
            </dd>
            {/* ADR-0149: each occurrence is its own record; the recorded recurrence links both. */}
            {s.previousSignalId && (
              <>
                <dt>Recurrence of</dt>
                <dd>
                  <Link href={`/t/${tenantId}/s/${s.previousSignalId}`}>
                    The earlier closed occurrence
                  </Link>
                </dd>
              </>
            )}
            {d.recurredAsId && (
              <>
                <dt>Recurred as</dt>
                <dd>
                  <Link href={`/t/${tenantId}/s/${d.recurredAsId}`}>The later occurrence</Link>
                </dd>
              </>
            )}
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
        </Section>

        <Section id="details-h" title="Reported details">
          <div className="grid gap-2 px-4 py-3">
            <p className="m-0 text-muted-foreground">Text from the reporter, shown as received.</p>
            {s.details ? (
              <pre className="code">{s.details}</pre>
            ) : (
              <p className="m-0 text-muted-foreground">None.</p>
            )}
          </div>
        </Section>

        <Section
          id="changes-h"
          title="Change records"
          count={d.changeRecords.length}
          action={
            write &&
            open &&
            s.taskId && (
              <FormOverlay trigger="New change record" size="sm" title="New change record">
                <ActionForm
                  id="change"
                  action={createChangeRecordAction.bind(null, tenantId, s.taskId, s.id)}
                  idempotencyKey={randomUUID()}
                  submit="Create change record"
                  pending="Creating…"
                  fields={[
                    {
                      kind: 'text',
                      name: 'summary',
                      label: 'Change',
                      required: true,
                      maxLength: 2000,
                    },
                    {
                      kind: 'textarea',
                      name: 'rollbackPlan',
                      label: 'Rollback plan',
                      maxLength: 5000,
                    },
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
              </FormOverlay>
            )
          }
        >
          {d.changeRecords.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No change records yet.</p>
          ) : (
            <div className="divide-y">
              {d.changeRecords.map((c) => (
                <article key={c.id} className="grid gap-3 px-4 py-4" aria-labelledby={`cr-${c.id}`}>
                  <h3
                    id={`cr-${c.id}`}
                    className="m-0 flex flex-wrap items-center gap-2 text-base font-medium"
                  >
                    {c.summary} <StatusBadge status={c.status} text={label(c.status)} />{' '}
                    <Badge variant="outline">{c.risk} risk</Badge>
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
                  {write && (
                    <div className="flex flex-wrap items-start gap-2">
                      {c.status === 'draft' && c.risk !== 'high' && (
                        <ActionForm
                          id={`approve-${c.id}`}
                          action={changeStepAction.bind(
                            null,
                            tenantId,
                            s.id,
                            c.id,
                            'approve',
                            c.version,
                          )}
                          submit="Approve change"
                          pending="Approving…"
                          fields={[]}
                        />
                      )}
                      {c.status === 'draft' && c.risk === 'high' && (
                        <FormOverlay
                          trigger={
                            <>
                              Ask for approval<span className="sr-only">: {c.summary}</span>
                            </>
                          }
                          size="sm"
                          title="Ask for approval"
                          description={`High-risk change: ${c.summary}`}
                        >
                          <ActionForm
                            id={`ask-${c.id}`}
                            action={requestChangeApprovalAction.bind(
                              null,
                              tenantId,
                              s.companyId,
                              c.id,
                            )}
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
                        </FormOverlay>
                      )}
                      {c.status === 'approved' && (
                        <ActionForm
                          id={`impl-${c.id}`}
                          action={changeStepAction.bind(
                            null,
                            tenantId,
                            s.id,
                            c.id,
                            'implement',
                            c.version,
                          )}
                          submit="Mark implemented"
                          pending="Saving…"
                          fields={[]}
                        />
                      )}
                      {c.status === 'implemented' && (
                        <FormOverlay
                          trigger={
                            <>
                              Record verification<span className="sr-only">: {c.summary}</span>
                            </>
                          }
                          size="sm"
                          title="Record verification"
                          description={c.summary}
                        >
                          <ActionForm
                            id={`verify-${c.id}`}
                            action={changeStepAction.bind(
                              null,
                              tenantId,
                              s.id,
                              c.id,
                              'verify',
                              c.version,
                            )}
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
                        </FormOverlay>
                      )}
                      {(c.status === 'implemented' || c.status === 'verified') && (
                        <FormOverlay
                          trigger={
                            <>
                              Roll back<span className="sr-only">: {c.summary}</span>
                            </>
                          }
                          variant="destructive"
                          size="sm"
                          title="Roll back"
                          description={c.summary}
                        >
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
                            destructive
                            confirm={{
                              title: 'Record this rollback?',
                              description: `“${c.summary}” is marked rolled back. This cannot be undone.`,
                              action: 'Record rollback',
                            }}
                            fields={[
                              {
                                kind: 'textarea',
                                name: 'reason',
                                label: 'Reason',
                                maxLength: 2000,
                              },
                              {
                                kind: 'text',
                                name: 'deploymentId',
                                label: 'Rollback deployment id (when a deployment carried it out)',
                                maxLength: 36,
                              },
                            ]}
                          />
                        </FormOverlay>
                      )}
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </Section>
      </div>
    </>
  );
}
