import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { Inbox, Plus } from 'lucide-react';
import {
  ApplicationPage,
  CapabilityRequestList,
  Company,
  ProjectPage,
  ReuseCandidateList,
  ReuseProposalList,
} from '@aicos/contracts';
import { label as cap, when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ActionForm } from '@/components/action-form';
import { createCapabilityAction } from '@/app/reuse-actions';
import { proposeReuseAction } from '@/app/portfolio-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canCreateProjects, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Cross-team requests' };

const label = (s: string) => cap(s.replace(/_/g, ' '));

export const dynamic = 'force-dynamic';

export default async function Requests({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, list, apps, projects, candidates, proposals] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(CapabilityRequestList, `/v1/companies/${c}/capability-requests`, t).then(must),
    api(ApplicationPage, `/v1/companies/${c}/applications?limit=100`, t).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t).then(must),
    api(ReuseCandidateList, `/v1/companies/${c}/reuse-candidates`, t).then(must),
    api(ReuseProposalList, `/v1/companies/${c}/reuse-proposals`, t).then(must),
  ]);
  const projectName = new Map(projects.items.map((x) => [x.id, x.name]));
  const titleOf = new Map(list.items.map((r) => [r.id, r.title]));
  const appName = new Map(apps.items.map((a) => [a.id, a.name]));
  const appOptions = apps.items.map((a) => ({ value: a.id, label: a.name }));
  const write = canCreateProjects(tenant.role);
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Cross-team requests"
        lede="When your team needs something another team’s application does not offer, ask the owning team here. They decide and build it in their own repository; your blocked work resumes when they deliver, and the request closes only after your own verification passes."
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write &&
          apps.items.length > 1 && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  Ask another team
                </>
              }
              variant="default"
              title="Ask another team for a capability"
            >
              <ActionForm
                id="cr"
                action={createCapabilityAction.bind(null, tenantId, companyId)}
                idempotencyKey={randomUUID()}
                submit="Send request"
                pending="Sending…"
                fields={[
                  {
                    kind: 'select',
                    name: 'requesterProjectId',
                    label: 'Your project',
                    options: projects.items.map((p) => ({ value: p.id, label: p.name })),
                  },
                  {
                    kind: 'select',
                    name: 'consumerApplicationId',
                    label: 'Your application',
                    options: appOptions,
                  },
                  {
                    kind: 'select',
                    name: 'providerApplicationId',
                    label: 'Application that should provide it',
                    options: appOptions,
                  },
                  {
                    kind: 'text',
                    name: 'title',
                    label: 'What you need',
                    required: true,
                    maxLength: 300,
                  },
                  {
                    kind: 'textarea',
                    name: 'requestedOutcome',
                    label: 'Outcome',
                    help: 'What your users can do once this exists.',
                    maxLength: 5000,
                  },
                  {
                    kind: 'textarea',
                    name: 'acceptanceCriteria',
                    label: 'Acceptance criteria',
                    help: 'One per line.',
                    maxLength: 5000,
                  },
                  {
                    kind: 'textarea',
                    name: 'gapEvidence',
                    label: 'Why the current interface is not enough',
                    help: 'What you checked and what is missing.',
                    maxLength: 2000,
                  },
                  {
                    kind: 'select',
                    name: 'targetEnvironment',
                    label: 'Needed in',
                    defaultValue: 'staging',
                    options: [
                      { value: 'development', label: 'Development' },
                      { value: 'staging', label: 'Staging' },
                      { value: 'production', label: 'Production' },
                    ],
                  },
                  {
                    kind: 'select',
                    name: 'dataClassification',
                    label: 'Data involved',
                    defaultValue: 'internal',
                    options: [
                      { value: 'public', label: 'Public' },
                      { value: 'internal', label: 'Internal' },
                      { value: 'confidential', label: 'Confidential' },
                      { value: 'restricted', label: 'Restricted' },
                    ],
                  },
                  {
                    kind: 'textarea',
                    name: 'blockedTaskIds',
                    label: 'Blocked tasks',
                    help: 'Optional. Task ids from your project, one per line. They are blocked until delivery.',
                    maxLength: 800,
                  },
                ]}
              />
            </FormOverlay>
          )
        }
      />
      <div className="grid gap-5">
        <Section id="cr-h" title="Capability requests" count={list.items.length}>
          {list.items.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Inbox aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No requests yet.</EmptyTitle>
              </EmptyHeader>
            </Empty>
          ) : (
            <Paged
              label="requests"
              head={
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Request</TableHead>
                    <TableHead className="max-sm:hidden">From</TableHead>
                    <TableHead className="max-sm:hidden">To</TableHead>
                    <TableHead className="max-sm:pr-4">State</TableHead>
                    <TableHead className="pr-4 max-sm:hidden">Opened</TableHead>
                  </TableRow>
                </TableHeader>
              }
              rows={list.items.map((r) => ({
                key: r.id,
                text: `${r.title} ${appName.get(r.consumerApplicationId) ?? ''} ${appName.get(r.providerApplicationId) ?? ''}`,
                node: (
                  <TableRow key={r.id}>
                    <TableCell className="max-w-96 pl-4 font-semibold sm:min-w-48 whitespace-normal">
                      <Link href={`/t/${tenantId}/cr/${r.id}`}>{r.title}</Link>
                      {r.escalatedAt && (
                        <>
                          {' '}
                          <StatusBadge status="blocked" text="Escalated" />
                        </>
                      )}
                      <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                        {appName.get(r.consumerApplicationId) ?? 'Unknown'} →{' '}
                        {appName.get(r.providerApplicationId) ?? 'Unknown'} · {when(r.createdAt)}
                      </span>
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {appName.get(r.consumerApplicationId) ?? 'Unknown'}
                    </TableCell>
                    <TableCell className="max-sm:hidden">
                      {appName.get(r.providerApplicationId) ?? 'Unknown'}
                    </TableCell>
                    <TableCell className="max-sm:pr-4">
                      <StatusBadge status={r.state} text={label(r.state)} />
                    </TableCell>
                    <TableCell className="pr-4 max-sm:hidden">
                      <span className="tabular-nums">{when(r.createdAt)}</span>
                    </TableCell>
                  </TableRow>
                ),
              }))}
            />
          )}
        </Section>

        <Section id="reuse-h" title="Recurring needs across applications">
          <p className="m-0 max-w-[80ch] px-4 py-3 text-muted-foreground">
            Groups of three or more requests with similar outcomes that went to two or more
            applications: the same capability may be getting built more than once.
          </p>
          {candidates.groups.length === 0 ? (
            <p className="m-0 border-t px-4 py-5 text-muted-foreground">
              No recurring needs found.
            </p>
          ) : (
            candidates.groups.map((g) => (
              <article key={g.requests.map((r) => r.id).join()} className="border-t px-4 py-3">
                <h3 className="m-0 text-sm font-semibold">
                  {g.requests.length} requests to {g.providerApplicationIds.length} applications
                </h3>
                <ul className="mt-2 mb-0 grid gap-1 pl-5">
                  {g.requests.map((r) => (
                    <li key={r.id}>
                      <Link href={`/t/${tenantId}/cr/${r.id}`}>{r.title}</Link> —{' '}
                      {appName.get(r.consumerApplicationId) ?? 'Unknown'} asked{' '}
                      {appName.get(r.providerApplicationId) ?? 'Unknown'} ({label(r.state)})
                    </li>
                  ))}
                </ul>
              </article>
            ))
          )}
        </Section>

        <Section
          id="proposals-h"
          title="Reuse proposals"
          count={proposals.items.length}
          action={
            write &&
            list.items.length > 1 && (
              <FormOverlay kind="sheet" trigger="Propose reuse" size="sm" title="Propose reuse">
                <ActionForm
                  id="reuse"
                  action={proposeReuseAction.bind(null, tenantId, companyId)}
                  idempotencyKey={randomUUID()}
                  submit="Propose reuse"
                  pending="Proposing…"
                  fields={[
                    {
                      kind: 'checkboxes',
                      name: 'requestIds',
                      label: 'Requests to serve with one capability',
                      defaultValues: candidates.groups[0]?.requests.map((r) => r.id) ?? [],
                      options: list.items.map((r) => ({ value: r.id, label: r.title })),
                    },
                    {
                      kind: 'select',
                      name: 'proposedOwnerProjectId',
                      label: 'Team that should own it',
                      options: projects.items.map((x) => ({ value: x.id, label: x.name })),
                    },
                    {
                      kind: 'textarea',
                      name: 'rationale',
                      label: 'Rationale',
                      help: 'Someone other than you approves it (architecture.reuse).',
                      maxLength: 5000,
                    },
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          {proposals.items.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No proposals yet.</p>
          ) : (
            <Paged
              label="reuse proposals"
              className="m-0 list-none divide-y p-0"
              rows={proposals.items.map((x) => ({
                key: x.id,
                text: `${x.requestIds.map((id) => titleOf.get(id) ?? '').join(' ')} ${projectName.get(x.proposedOwnerProjectId) ?? ''}`,
                node: (
                  <li key={x.id} className="px-4 py-3">
                    {x.requestIds.map((id) => titleOf.get(id) ?? 'request').join(', ')} → owned by{' '}
                    {projectName.get(x.proposedOwnerProjectId) ?? 'Unknown'}: {label(x.status)}
                    {x.approvalRequestId && (
                      <>
                        {' '}
                        (
                        <Link href={`/t/${tenantId}/approvals/${x.approvalRequestId}`}>
                          approval {x.approvalStatus ?? ''}
                        </Link>
                        )
                      </>
                    )}
                  </li>
                ),
              }))}
            />
          )}
        </Section>
      </div>
    </>
  );
}
