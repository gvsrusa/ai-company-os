import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  Company,
  OperationsSettings,
  PolicyAttestationList,
  ServiceOwnershipList,
  Severity,
  SignalKind,
  SignalList,
  SignalSourceList,
} from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { assignSignalAction, disableSignalSourceAction } from '@/app/admin-actions';
import { personFields, personLabel } from '@/components/person';
import {
  attestPolicyAction,
  createSignalSourceAction,
  reportSignalAction,
  setOnCallAction,
  setThresholdAction,
} from '@/app/incident-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Incidents and operations' };

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const SUBJECT: Record<string, string> = {
  approval_policy: 'Approval policies',
  execution_policy: 'Agent execution policy',
  access_grants: 'Access grants',
  worker_pools: 'Private worker pools',
};

/**
 * OPS-004/005/006: the company's signals (incidents, alerts, vulnerabilities, test failures),
 * the triage queue, the task threshold, signed webhook sources, service ownership with on-call,
 * and policy attestations. Reported titles are untrusted text and are rendered as plain text.
 */
export default async function Incidents({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, open, settings, owners, attestations, people] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(SignalList, `/v1/companies/${c}/signals?status=open`, t).then(must),
    api(OperationsSettings, `/v1/companies/${c}/operations-settings`, t).then(must),
    api(ServiceOwnershipList, `/v1/companies/${c}/service-ownership`, t).then(must),
    api(PolicyAttestationList, `/v1/companies/${c}/policy-attestations`, t).then(must),
    loadPeople(tenantId),
  ]);
  const manage = canManageCompanies(tenant.role);
  const write = canCreateProjects(tenant.role);
  const sources = manage
    ? must(await api(SignalSourceList, `/v1/companies/${c}/signal-sources`, t)).items
    : [];
  const apps = owners.items.map((o) => ({ value: o.applicationId, label: o.applicationName }));
  const untriaged = open.items.filter((s) => !s.applicationId);
  const appName = (id: string | null) =>
    owners.items.find((o) => o.applicationId === id)?.applicationName ?? '—';
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Incidents and operations"
      />
      <p className="hint">
        Signals at or above <strong>{settings.severityThreshold}</strong> severity that name an
        application create a remediation task in that application’s owning project. Signals without
        an application wait below for triage; nothing is assigned by guesswork.
      </p>

      <section className="section" aria-labelledby="open-h">
        <h2 id="open-h">Open signals</h2>
        {open.items.length === 0 ? (
          <p className="empty">No open signals.</p>
        ) : (
          <div className="scroll-x">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Signal</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Severity</th>
                  <th scope="col">Application</th>
                  <th scope="col">Received</th>
                  <th scope="col">Task</th>
                </tr>
              </thead>
              <tbody>
                {open.items.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <Link href={`/t/${tenantId}/s/${s.id}`}>{s.title}</Link>
                    </td>
                    <td>{label(s.kind)}</td>
                    <td>
                      <span className={`tag tag-${s.severity}`}>{s.severity}</span>
                    </td>
                    <td>{s.applicationId ? appName(s.applicationId) : 'Unassigned'}</td>
                    <td>{when(s.receivedAt)}</td>
                    <td>
                      {s.taskId ? <Link href={`/t/${tenantId}/task/${s.taskId}`}>Task</Link> : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <h3>Waiting for triage</h3>
        {untriaged.length === 0 ? (
          <p className="empty">Every open signal names its application.</p>
        ) : (
          <ul className="stack">
            {untriaged.map((s) => (
              <li key={s.id}>
                <Link href={`/t/${tenantId}/s/${s.id}`}>{s.title}</Link> ({label(s.kind)},{' '}
                {s.severity}, received {when(s.receivedAt)})
                {write && apps.length > 0 && (
                  <div role="group" aria-label={`Assign “${s.title}”`}>
                    <ActionForm
                      id={`assign-${s.id}`}
                      action={assignSignalAction.bind(null, tenantId, companyId, s.id, s.version)}
                      submit="Assign to application"
                      pending="Assigning…"
                      fields={[
                        {
                          kind: 'select',
                          name: 'applicationId',
                          label: `Application for “${s.title}”`,
                          options: apps,
                        },
                      ]}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {write && (
        <section className="section" aria-labelledby="report-h">
          <h2 id="report-h">Report a signal</h2>
          <ActionForm
            id="report"
            action={reportSignalAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Report signal"
            pending="Reporting…"
            fields={[
              {
                kind: 'select',
                name: 'kind',
                label: 'Kind',
                options: SignalKind.options.map((k) => ({ value: k, label: label(k) })),
              },
              {
                kind: 'select',
                name: 'severity',
                label: 'Severity',
                defaultValue: 'high',
                options: Severity.options.map((s) => ({ value: s, label: cap(s) })),
              },
              { kind: 'text', name: 'title', label: 'Title', required: true, maxLength: 300 },
              { kind: 'textarea', name: 'details', label: 'Details', maxLength: 10000 },
              {
                kind: 'select',
                name: 'applicationId',
                label: 'Application',
                options: [{ value: '', label: 'Not known yet (triage later)' }, ...apps],
              },
            ]}
          />
        </section>
      )}

      <section className="section" aria-labelledby="own-h">
        <h2 id="own-h">Service ownership</h2>
        {owners.items.length === 0 ? (
          <p className="empty">No applications registered.</p>
        ) : (
          <div className="scroll-x">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Application</th>
                  <th scope="col">Owning project</th>
                  <th scope="col">Department</th>
                  <th scope="col">Manager</th>
                  <th scope="col">On call</th>
                  <th scope="col">Open signals</th>
                </tr>
              </thead>
              <tbody>
                {owners.items.map((o) => (
                  <tr key={o.applicationId}>
                    <td>
                      <Link href={`/t/${tenantId}/a/${o.applicationId}`}>{o.applicationName}</Link>
                    </td>
                    <td>
                      <Link href={`/t/${tenantId}/p/${o.owningProjectId}`}>
                        {o.owningProjectName}
                      </Link>
                    </td>
                    <td>{o.departmentName ?? 'None'}</td>
                    <td>{o.managerUserId ? personLabel(o.managerUserId, people) : 'None'}</td>
                    <td>
                      {o.onCallUserId ? personLabel(o.onCallUserId, people) : 'Nobody'}
                      {write && (
                        <details>
                          <summary>Change</summary>
                          <ActionForm
                            id={`oncall-${o.applicationId}`}
                            action={setOnCallAction.bind(
                              null,
                              tenantId,
                              companyId,
                              o.applicationId,
                              o.version,
                            )}
                            submit="Save on-call"
                            pending="Saving…"
                            fields={personFields(
                              'onCallUserId',
                              'On call',
                              people,
                              o.onCallUserId,
                              {
                                noneLabel: 'Nobody',
                              },
                            )}
                          />
                        </details>
                      )}
                    </td>
                    <td>{o.openSignals}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="section" aria-labelledby="att-h">
        <h2 id="att-h">Policy attestations</h2>
        <dl className="kv">
          {attestations.status.map((s) => (
            <div key={s.subject}>
              <dt>{SUBJECT[s.subject]}</dt>
              <dd>
                {s.overdue ? <strong>Overdue</strong> : 'Current'}
                {s.latest &&
                  `: attested by ${personLabel(s.latest.attestedBy, people)} on ${when(s.latest.attestedAt)}, ${
                    s.overdue ? 'expired' : 'expires'
                  } ${when(s.latest.expiresAt)}`}
              </dd>
            </div>
          ))}
        </dl>
        {manage && (
          <ActionForm
            id="attest"
            action={attestPolicyAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Attest review"
            pending="Recording…"
            fields={[
              {
                kind: 'select',
                name: 'subject',
                label: 'What you reviewed',
                options: Object.entries(SUBJECT).map(([value, l]) => ({ value, label: l })),
              },
              {
                kind: 'textarea',
                name: 'note',
                label: 'Note',
                help: 'Valid for 90 days.',
                maxLength: 2000,
              },
            ]}
          />
        )}
      </section>

      {manage && (
        <section className="section" aria-labelledby="cfg-h">
          <h2 id="cfg-h">Intake settings</h2>
          <ActionForm
            id="threshold"
            action={setThresholdAction.bind(null, tenantId, companyId, settings.version)}
            submit="Save threshold"
            pending="Saving…"
            fields={[
              {
                kind: 'select',
                name: 'severityThreshold',
                label: 'Create a task at or above',
                defaultValue: settings.severityThreshold,
                options: Severity.options.map((s) => ({ value: s, label: cap(s) })),
              },
            ]}
          />
          <h3>Signed webhook sources</h3>
          <p className="hint">
            Senders POST JSON to the source’s path with <code>X-AICOS-Timestamp</code> (Unix
            seconds) and <code>X-AICOS-Signature: sha256=HMAC(secret, timestamp + “.” + body)</code>
            . Deliveries older than five minutes are refused; repeats of an <code>externalId</code>{' '}
            are recorded once.
          </p>
          {sources.length === 0 ? (
            <p className="empty">No sources.</p>
          ) : (
            <ul className="stack">
              {sources.map((s) => (
                <li key={s.id}>
                  {s.name} ({s.status}): <code>{s.webhookPath}</code>, secret{' '}
                  <code>{s.secretRef}</code>
                  {s.status === 'active' && (
                    <ActionForm
                      id={`disable-source-${s.id}`}
                      action={disableSignalSourceAction.bind(
                        null,
                        tenantId,
                        companyId,
                        s.id,
                        s.name,
                        s.version,
                      )}
                      submit={`Disable ${s.name}`}
                      confirmSubmit={`Confirm: disable ${s.name}`}
                      pending="Disabling…"
                      fields={[]}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
          <ActionForm
            id="source"
            action={createSignalSourceAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Add source"
            pending="Adding…"
            fields={[
              { kind: 'text', name: 'name', label: 'Name', required: true, maxLength: 200 },
              {
                kind: 'text',
                name: 'secretRef',
                label: 'Secret reference',
                help: 'vault:NAME for a secret on the Secrets page, or env:NAME in this organization’s namespace. The signing secret itself is never typed here.',
                required: true,
                maxLength: 70,
              },
            ]}
          />
        </section>
      )}
    </>
  );
}
