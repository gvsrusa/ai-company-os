import Link from 'next/link';
import { Peek } from '@/components/peek';
import { randomUUID } from 'node:crypto';
import { Plus, Siren } from 'lucide-react';
import {
  Company,
  Environment,
  OperationsSettings,
  PolicyAttestationList,
  ServiceOwnershipList,
  Severity,
  SignalKind,
  SignalList,
  SignalSourceList,
} from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { Mono, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Badge } from '@/components/ui/badge';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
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
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Incidents' };

export const dynamic = 'force-dynamic';

const label = (s: string) => cap(s.replace(/_/g, ' '));
const SUBJECT: Record<string, string> = {
  approval_policy: 'Approval policies',
  execution_policy: 'Agent execution policy',
  access_grants: 'Access grants',
  worker_pools: 'Private worker pools',
};

const TABS = ['signals', 'ownership', 'attestations', 'settings'] as const;

/**
 * OPS-004/005/006: the company's signals (incidents, alerts, vulnerabilities, test failures),
 * the triage queue, the task threshold, signed webhook sources, service ownership with on-call,
 * and policy attestations. Reported titles are untrusted text and are rendered as plain text.
 */
export default async function Incidents({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const asked = (await searchParams).tab;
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
  // Settings holds only owner/admin controls, so the tab exists only for them.
  const found = TABS.find((x) => x === asked) ?? 'signals';
  const tab = found === 'settings' && !manage ? 'signals' : found;
  const sources = manage
    ? must(await api(SignalSourceList, `/v1/companies/${c}/signal-sources`, t)).items
    : [];
  const apps = owners.items.map((o) => ({ value: o.applicationId, label: o.applicationName }));
  const untriaged = open.items.filter((s) => !s.applicationId);
  const appName = (id: string | null) =>
    owners.items.find((o) => o.applicationId === id)?.applicationName ?? '—';
  const here = `/t/${tenantId}/c/${companyId}/incidents`;
  // The same dialog opens from the page head and from the empty state.
  const reportSignal = (text: string) => (
    <FormOverlay
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
        </>
      }
      variant="default"
      title="Report a signal"
    >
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
          {
            kind: 'select',
            name: 'environment',
            label: 'Environment observed in',
            options: [
              { value: '', label: 'Not reported' },
              ...Environment.options.map((e) => ({ value: e, label: cap(e) })),
            ],
          },
        ]}
      />
    </FormOverlay>
  );
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Incidents"
        lede={
          <>
            Signals at <strong>{settings.severityThreshold}</strong> severity or above that name an
            application become remediation tasks in its owning project; the rest wait for triage.
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write && tab === 'signals' && open.items.length > 0 && reportSignal('Report a signal')
        }
      />
      <TabNav
        label="Incident sections"
        current={tab}
        href={(k) => (k === 'signals' ? here : `${here}?tab=${k}`)}
        tabs={[
          { key: 'signals', text: 'Signals', count: open.items.length },
          { key: 'ownership', text: 'Ownership', count: owners.items.length },
          { key: 'attestations', text: 'Attestations' },
          ...(manage ? [{ key: 'settings', text: 'Settings' }] : []),
        ]}
      />

      {tab === 'signals' && (
        <div className="grid gap-5">
          <Section id="open-h" title="Open signals" count={open.items.length}>
            {open.items.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <Siren aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No open signals.</EmptyTitle>
                </EmptyHeader>
                {write && <EmptyContent>{reportSignal('Report a signal')}</EmptyContent>}
              </Empty>
            ) : (
              <Paged
                label="open signals"
                head={
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Signal</TableHead>
                      <TableHead>Kind</TableHead>
                      <TableHead>Severity</TableHead>
                      <TableHead>Application</TableHead>
                      <TableHead>Received</TableHead>
                      <TableHead>Task</TableHead>
                      <TableHead className="pr-4">
                        <span className="sr-only">Preview</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                }
                rows={open.items.map((s) => ({
                  key: s.id,
                  text: `${s.title} ${s.applicationId ? appName(s.applicationId) : ''}`,
                  node: (
                    <TableRow key={s.id}>
                      <TableCell className="max-w-96 min-w-48 pl-4 font-semibold whitespace-normal">
                        <Link href={`/t/${tenantId}/s/${s.id}`}>{s.title}</Link>
                      </TableCell>
                      <TableCell>{label(s.kind)}</TableCell>
                      <TableCell>
                        <Badge variant="outline">{s.severity}</Badge>
                      </TableCell>
                      <TableCell className={s.applicationId ? '' : 'text-muted-foreground'}>
                        {s.applicationId ? appName(s.applicationId) : 'Unassigned'}
                      </TableCell>
                      <TableCell>
                        <span className="tabular-nums">{when(s.receivedAt)}</span>
                      </TableCell>
                      <TableCell>
                        {s.taskId ? (
                          <Link href={`/t/${tenantId}/task/${s.taskId}`}>
                            Task<span className="sr-only"> for {s.title}</span>
                          </Link>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                      <TableCell className="pr-4 text-right">
                        <Peek tenantId={tenantId} kind="signal" id={s.id} name={s.title} />
                      </TableCell>
                    </TableRow>
                  ),
                }))}
              />
            )}
          </Section>

          <Section id="triage-h" title="Waiting for triage" count={untriaged.length}>
            {untriaged.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">
                Every open signal names its application.
              </p>
            ) : (
              <Paged
                label="signals waiting for triage"
                className="m-0 list-none divide-y p-0"
                rows={untriaged.map((s) => ({
                  key: s.id,
                  text: s.title,
                  node: (
                    <li
                      key={s.id}
                      className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
                    >
                      <div className="min-w-0 flex-1">
                        <Link href={`/t/${tenantId}/s/${s.id}`} className="font-semibold">
                          {s.title}
                        </Link>{' '}
                        <span className="text-muted-foreground">
                          ({label(s.kind)}, {s.severity}, received {when(s.receivedAt)})
                        </span>
                      </div>
                      {write && apps.length > 0 && (
                        <FormOverlay
                          trigger={
                            <>
                              Assign<span className="sr-only"> “{s.title}”</span>
                            </>
                          }
                          size="sm"
                          title="Assign to application"
                          description={`Name the application “${s.title}” belongs to.`}
                        >
                          <div role="group" aria-label={`Assign “${s.title}”`}>
                            <ActionForm
                              id={`assign-${s.id}`}
                              action={assignSignalAction.bind(
                                null,
                                tenantId,
                                companyId,
                                s.id,
                                s.version,
                              )}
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
                        </FormOverlay>
                      )}
                    </li>
                  ),
                }))}
              />
            )}
          </Section>
        </div>
      )}

      {tab === 'ownership' && (
        <Section id="own-h" title="Service ownership" count={owners.items.length}>
          {owners.items.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No applications registered.</p>
          ) : (
            <Paged
              label="applications"
              head={
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Application</TableHead>
                    <TableHead>Owning project</TableHead>
                    <TableHead>Department</TableHead>
                    <TableHead>Manager</TableHead>
                    <TableHead>On call</TableHead>
                    <TableHead className={write ? '' : 'pr-4'}>Open signals</TableHead>
                    {write && (
                      <TableHead className="pr-4">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    )}
                  </TableRow>
                </TableHeader>
              }
              rows={owners.items.map((o) => ({
                key: o.applicationId,
                text: `${o.applicationName} ${o.owningProjectName} ${o.departmentName ?? ''}`,
                node: (
                  <TableRow key={o.applicationId}>
                    <TableCell className="pl-4 font-semibold">
                      <Link href={`/t/${tenantId}/a/${o.applicationId}`}>{o.applicationName}</Link>
                    </TableCell>
                    <TableCell>
                      <Link href={`/t/${tenantId}/p/${o.owningProjectId}`}>
                        {o.owningProjectName}
                      </Link>
                    </TableCell>
                    <TableCell className={o.departmentName ? '' : 'text-muted-foreground'}>
                      {o.departmentName ?? 'None'}
                    </TableCell>
                    <TableCell className={o.managerUserId ? '' : 'text-muted-foreground'}>
                      {o.managerUserId ? personLabel(o.managerUserId, people) : 'None'}
                    </TableCell>
                    <TableCell className={o.onCallUserId ? '' : 'text-muted-foreground'}>
                      {o.onCallUserId ? personLabel(o.onCallUserId, people) : 'Nobody'}
                    </TableCell>
                    <TableCell className={write ? '' : 'pr-4'}>{o.openSignals}</TableCell>
                    {write && (
                      <TableCell className="pr-4 text-right">
                        <FormOverlay
                          trigger={
                            <>
                              Change
                              <span className="sr-only"> on call for {o.applicationName}</span>
                            </>
                          }
                          size="sm"
                          title={`On call for ${o.applicationName}`}
                        >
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
                        </FormOverlay>
                      </TableCell>
                    )}
                  </TableRow>
                ),
              }))}
            />
          )}
        </Section>
      )}

      {tab === 'attestations' && (
        <Section
          id="att-h"
          title="Policy attestations"
          action={
            manage && (
              <FormOverlay trigger="Attest review" size="sm" title="Attest review">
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
              </FormOverlay>
            )
          }
        >
          <div className="px-4 py-4">
            <dl className="kv">
              {attestations.status.map((s) => (
                <div key={s.subject}>
                  <dt>{SUBJECT[s.subject]}</dt>
                  <dd>
                    <StatusBadge
                      status={s.overdue ? 'pending' : 'active'}
                      text={
                        !s.latest
                          ? 'Never attested'
                          : s.overdue
                            ? `Overdue since ${when(s.latest.expiresAt)}`
                            : 'Current'
                      }
                    />
                    {s.latest &&
                      ` Attested by ${personLabel(s.latest.attestedBy, people)} on ${when(s.latest.attestedAt)}${
                        s.overdue ? '.' : `, expires ${when(s.latest.expiresAt)}.`
                      }`}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </Section>
      )}

      {tab === 'settings' && manage && (
        <div className="grid gap-5">
          <Section
            id="cfg-h"
            title="Intake settings"
            action={
              <FormOverlay trigger="Change threshold" size="sm" title="Change threshold">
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
              </FormOverlay>
            }
          >
            <div className="px-4 py-4">
              <dl className="kv">
                <dt>Create a task at or above</dt>
                <dd>{cap(settings.severityThreshold)}</dd>
              </dl>
            </div>
          </Section>

          <Section
            id="sources-h"
            title="Signed webhook sources"
            count={sources.length}
            action={
              <FormOverlay
                trigger={
                  <>
                    <Plus aria-hidden="true" />
                    Add source
                  </>
                }
                size="sm"
                title="Add source"
              >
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
              </FormOverlay>
            }
          >
            <p className="m-0 max-w-[80ch] border-b px-4 py-3 text-muted-foreground">
              Senders POST JSON to the source’s path with <Mono>X-AICOS-Timestamp</Mono> (Unix
              seconds) and{' '}
              <Mono>X-AICOS-Signature: sha256=HMAC(secret, timestamp + “.” + body)</Mono>.
              Deliveries older than five minutes are refused; repeats of an <Mono>externalId</Mono>{' '}
              are recorded once.
            </p>
            {sources.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">No sources.</p>
            ) : (
              <Paged
                label="signal sources"
                head={
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Name</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Webhook path</TableHead>
                      <TableHead>Secret</TableHead>
                      <TableHead className="pr-4">
                        <span className="sr-only">Actions</span>
                      </TableHead>
                    </TableRow>
                  </TableHeader>
                }
                rows={sources.map((s) => ({
                  key: s.id,
                  text: `${s.name} ${s.webhookPath}`,
                  node: (
                    <TableRow key={s.id}>
                      <TableCell className="pl-4 font-semibold">{s.name}</TableCell>
                      <TableCell>
                        <StatusBadge status={s.status} />
                      </TableCell>
                      <TableCell>
                        <Mono>{s.webhookPath}</Mono>
                      </TableCell>
                      <TableCell>
                        <Mono>{s.secretRef}</Mono>
                      </TableCell>
                      <TableCell className="pr-4 text-right">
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
                            confirmSubmit={`Disable ${s.name}`}
                            pending="Disabling…"
                            destructive
                            fields={[]}
                          />
                        )}
                      </TableCell>
                    </TableRow>
                  ),
                }))}
              />
            )}
          </Section>
        </div>
      )}
    </>
  );
}
