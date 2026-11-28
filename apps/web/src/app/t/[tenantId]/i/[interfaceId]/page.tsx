import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  ApplicationDetail,
  ApplicationPage,
  ChangeProposalList,
  Company,
  InterfaceDetail,
} from '@aicos/contracts';
import { Upload } from 'lucide-react';
import { label, when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { RailPlace } from '@/components/rail';
import { declareConsumerAction, publishVersionAction } from '@/app/catalog-actions';
import { ChangeProposals } from '@/components/reuse-bits';
import { VersionLifecycle } from '@/components/portfolio-bits';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the interface's name; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; interfaceId: string }>;
}): Promise<Metadata> {
  const { tenantId, interfaceId } = await params;
  // ponytail: a second read of the interface per request; share it with the page if it shows up
  // in timings.
  const r = await api(InterfaceDetail, `/v1/interfaces/${encodeURIComponent(interfaceId)}`, {
    tenantId,
  });
  return { title: r.ok ? r.data.name : 'Interface' };
}

export const dynamic = 'force-dynamic';

/** How each protocol's contract and operations are named (ADR-0044). */
const PROTOCOL = {
  openapi: {
    name: 'OpenAPI',
    document: 'OpenAPI document (JSON)',
    help: 'OpenAPI 3.0 or 3.1. References must point inside the document.',
    method: 'Method',
    path: 'Path',
  },
  asyncapi: {
    name: 'AsyncAPI',
    document: 'AsyncAPI document (JSON)',
    help: 'AsyncAPI 2.0–2.6 or 3.0 with JSON Schema payloads. References must point inside the document.',
    method: 'Action',
    path: 'Channel',
  },
  json_schema_event: {
    name: 'JSON Schema event',
    document: 'Event payload schema (JSON)',
    help: 'JSON Schema Draft 2020-12; its title names the event. References must point inside the document.',
    method: 'Kind',
    path: 'Event',
  },
} as const;

const ENVIRONMENTS = [
  { value: 'development', label: 'Development' },
  { value: 'staging', label: 'Staging' },
  { value: 'production', label: 'Production' },
];

export default async function InterfaceRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; interfaceId: string }>;
  searchParams: Promise<{ tab?: string }>;
}) {
  const { tenantId, interfaceId } = await params;
  const asked = (await searchParams).tab;
  const t = { tenantId };
  const [tenant, i] = await Promise.all([
    loadTenant(tenantId),
    api(InterfaceDetail, `/v1/interfaces/${encodeURIComponent(interfaceId)}`, t).then(must),
  ]);
  const owner = must(
    await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(i.applicationId)}`, t),
  );
  const companyId = owner.application.companyId;
  const apps = must(
    await api(
      ApplicationPage,
      `/v1/companies/${encodeURIComponent(companyId)}/applications?limit=100`,
      t,
    ),
  );
  // Only the breadcrumb needs the company's name; the page still renders without it.
  const company = await api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t);
  // Approved proposals are what a breaking publish must name; offer them instead of an id field.
  const approved = await api(
    ChangeProposalList,
    `/v1/interfaces/${encodeURIComponent(interfaceId)}/change-proposals`,
    t,
  ).then((r) => (r.ok ? r.data.items.filter((p) => p.status === 'approved') : []));
  const latest = i.versions[0];
  const write = canCreateProjects(tenant.role);
  const manage = canManageCompanies(tenant.role);
  const consumers = apps.items.filter((a) => a.id !== i.applicationId);
  const protocol = PROTOCOL[i.protocol];
  // The lifecycle of versions exists only once a version is published.
  const tabs = [
    { key: 'versions', text: 'Versions', count: i.versions.length },
    ...(i.versions.length > 0 ? [{ key: 'lifecycle', text: 'Lifecycle' }] : []),
    { key: 'proposals', text: 'Change proposals' },
  ];
  const tab = tabs.find((x) => x.key === asked)?.key ?? 'versions';
  const here = `/t/${tenantId}/i/${interfaceId}`;
  const companyHref = `/t/${tenantId}/c/${companyId}`;
  return (
    <>
      <RailPlace companyId={companyId} label={i.applicationName} section="portfolio" />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={companyHref}>{company.ok ? company.data.name : 'Company'}</Link> ›{' '}
        <Link href={`${companyHref}/portfolio`}>Portfolio</Link> ›{' '}
        <Link href={`/t/${tenantId}/a/${i.applicationId}`}>{i.applicationName}</Link> ›{' '}
        <span>{i.name}</span>
      </nav>
      <PageHead
        title={i.name}
        lede={`${protocol.name} interface owned by ${i.applicationName}, classified ${label(i.classification)}`}
        meta={
          latest ? (
            <>
              <StatusBadge status={latest.lifecycle} />
              <span className="text-foreground">
                <span className="text-muted-foreground">Latest version</span>{' '}
                <Mono>{latest.semanticVersion}</Mono>
              </span>
            </>
          ) : (
            <span>No version published</span>
          )
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write && (
            <>
              {latest && consumers.length > 0 && (
                <FormOverlay
                  trigger="Record a consumer"
                  title="Record a consumer"
                  description="Declare that another application in this company uses a published version. Declared dependencies count as known consumers when this interface changes."
                >
                  <ActionForm
                    id="consumer"
                    action={declareConsumerAction.bind(null, tenantId, interfaceId)}
                    idempotencyKey={randomUUID()}
                    submit="Record consumer"
                    pending="Recording…"
                    fields={[
                      {
                        kind: 'select',
                        name: 'consumerApplicationId',
                        label: 'Consuming application',
                        options: consumers.map((a) => ({ value: a.id, label: a.name })),
                      },
                      {
                        kind: 'select',
                        name: 'interfaceVersionId',
                        label: 'Version used',
                        options: i.versions.map((v) => ({ value: v.id, label: v.semanticVersion })),
                      },
                      {
                        kind: 'select',
                        name: 'environment',
                        label: 'Environment',
                        defaultValue: 'staging',
                        options: ENVIRONMENTS,
                      },
                    ]}
                  />
                </FormOverlay>
              )}
              <FormOverlay
                kind="sheet"
                trigger={
                  <>
                    <Upload aria-hidden="true" />
                    Publish a version
                  </>
                }
                variant="default"
                title="Publish a version"
                description="Published versions are immutable. The digest identifies the exact contract content."
              >
                <ActionForm
                  id="publish"
                  action={publishVersionAction.bind(null, tenantId, interfaceId)}
                  idempotencyKey={randomUUID()}
                  submit="Publish version"
                  pending="Validating and publishing…"
                  fields={[
                    {
                      kind: 'text',
                      name: 'semanticVersion',
                      label: 'Version',
                      help: 'Semantic version, for example 1.2.0.',
                      required: true,
                      maxLength: 64,
                    },
                    {
                      kind: 'checkboxes',
                      name: 'environments',
                      label: 'Available in',
                      defaultValues: ['staging'],
                      options: ENVIRONMENTS,
                    },
                    {
                      kind: 'text',
                      name: 'requiredScopes',
                      label: 'Required scopes',
                      help: 'Optional, separated by spaces, for example orders.read',
                      maxLength: 500,
                    },
                    ...(approved.length > 0
                      ? [
                          {
                            kind: 'select' as const,
                            name: 'changeProposalId',
                            label: 'Approved change proposal',
                            defaultValue: '',
                            options: [
                              { value: '', label: 'None (non-breaking change)' },
                              ...approved.map((p) => ({
                                value: p.id,
                                label: `${p.baselineSemanticVersion} → ${p.candidateSemanticVersion}, approved`,
                              })),
                            ],
                          },
                        ]
                      : []),
                    {
                      kind: 'textarea',
                      name: 'contract',
                      label: protocol.document,
                      help:
                        approved.length > 0
                          ? protocol.help
                          : `${protocol.help} A breaking change needs an approved change proposal first (Change proposals tab).`,
                      code: true,
                      maxLength: 1_000_000,
                    },
                  ]}
                />
              </FormOverlay>
            </>
          )
        }
      />

      <TabNav
        label="Interface sections"
        current={tab}
        href={(k) => (k === 'versions' ? here : `${here}?tab=${k}`)}
        tabs={tabs}
      />

      {tab === 'versions' && (
        <div className="grid gap-5">
          <Section id="versions-h" title="Published versions" count={i.versions.length}>
            <p className="m-0 border-b px-4 py-3 text-muted-foreground">
              Published versions are immutable. The digest identifies the exact contract content.
            </p>
            {i.versions.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">Nothing published yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">Version</TableHead>
                    <TableHead className="max-sm:hidden">Digest</TableHead>
                    <TableHead className="max-sm:hidden">Environments</TableHead>
                    <TableHead className="max-sm:hidden">Required scopes</TableHead>
                    <TableHead className="max-sm:hidden">Published</TableHead>
                    <TableHead className="pr-4">Lifecycle</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {i.versions.map((v) => (
                    <TableRow key={v.id}>
                      <TableCell className="pl-4 font-semibold">
                        <Mono>{v.semanticVersion}</Mono>
                        <span className="block text-[13px] font-normal text-muted-foreground sm:hidden max-sm:whitespace-normal">
                          {v.environments.map(label).join(', ') || 'No environment'} · published{' '}
                          {when(v.publishedAt)}
                        </span>
                      </TableCell>
                      <TableCell title={v.contractDigest} className="max-sm:hidden">
                        <Mono>{shortDigest(v.contractDigest)}</Mono>
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {v.environments.map(label).join(', ')}
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {v.requiredScopes.length ? v.requiredScopes.join(', ') : 'None'}
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        <span className="tabular-nums">{when(v.publishedAt)}</span>
                      </TableCell>
                      <TableCell className="pr-4 max-sm:whitespace-normal">
                        <StatusBadge status={v.lifecycle} />
                        {v.sunsetDate && v.lifecycle === 'deprecated' && (
                          <>
                            , sunset <Mono>{v.sunsetDate}</Mono>
                          </>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Section>

          {latest && (
            <Section id="ops-h" title={`Operations in ${latest.semanticVersion}`}>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="pl-4">{protocol.method}</TableHead>
                    <TableHead className="max-sm:pr-4">{protocol.path}</TableHead>
                    <TableHead className="pr-4 max-sm:hidden">Operation</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {latest.operations.map((o) => (
                    <TableRow key={`${o.method} ${o.path}`}>
                      <TableCell className="pl-4 font-semibold">{o.method}</TableCell>
                      <TableCell className="max-sm:pr-4 max-sm:whitespace-normal">
                        <code className="break-all">{o.path}</code>
                        <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                          {o.summary ?? o.operationId ?? ''}
                        </span>
                      </TableCell>
                      <TableCell className="pr-4 whitespace-normal max-sm:hidden">
                        {o.summary ?? o.operationId ?? ''}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Section>
          )}
        </div>
      )}

      {tab === 'lifecycle' && (
        <div className="grid gap-5">
          <VersionLifecycle
            tenantId={tenantId}
            companyId={companyId}
            interfaceId={interfaceId}
            versions={i.versions}
            write={write}
            manage={manage}
          />
        </div>
      )}

      {tab === 'proposals' && (
        <div className="grid gap-5">
          <ChangeProposals
            tenantId={tenantId}
            interfaceId={interfaceId}
            write={write}
            manage={manage}
          />
        </div>
      )}
    </>
  );
}
