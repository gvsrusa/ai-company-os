import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ApplicationDetail, AssetGraph, Company, ConnectionList } from '@aicos/contracts';
import { Plus } from 'lucide-react';
import { AssetGraphView } from '@/components/asset-graph';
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
import { ProvenanceTag, VerificationTag, shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import { RailPlace } from '@/components/rail';
import {
  createDataAssetAction,
  createInterfaceAction,
  registerRepositoryAction,
} from '@/app/catalog-actions';
import { verifyRepositoryAction } from '@/app/engineering-actions';
import { syncSecurityAlertsAction } from '@/app/incident-actions';
import { AccessGrants } from '@/components/reuse-bits';
import { Releases } from '@/components/releases';
import { MergePolicyControl } from '@/components/contract-evidence';
import { RequiredChecksControl } from '@/components/required-checks';
import { MergeModeControl } from '@/components/merge-mode';
import { TestProfileControl } from '@/components/test-profile';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the application's name; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; applicationId: string }>;
}): Promise<Metadata> {
  const { tenantId, applicationId } = await params;
  // ponytail: a second read of the application per request; share it with the page if it shows
  // up in timings.
  const r = await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(applicationId)}`, {
    tenantId,
  });
  return { title: r.ok ? r.data.application.name : 'Application' };
}

export const dynamic = 'force-dynamic';

const classifications = ['public', 'internal', 'confidential', 'restricted'].map((v) => ({
  value: v,
  label: label(v),
}));
const TABS = ['interfaces', 'dependencies', 'repositories', 'releases', 'data', 'access'] as const;

export default async function ApplicationRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; applicationId: string }>;
  searchParams: Promise<{
    tab?: string;
    depth?: string;
    direction?: string;
    environment?: string;
    build?: string;
  }>;
}) {
  const { tenantId, applicationId } = await params;
  const sp = await searchParams;
  // The asset graph sits on the Dependencies tab; a link that carries only its filters opens it.
  const filtered =
    sp.depth !== undefined || sp.direction !== undefined || sp.environment !== undefined;
  // ADR-0095: a link to one build (from search) opens Releases with that build selected.
  const tab =
    TABS.find((x) => x === sp.tab) ??
    (filtered ? 'dependencies' : sp.build !== undefined ? 'releases' : 'interfaces');
  const depth = ['1', '2', '3', '4'].includes(sp.depth ?? '') ? Number(sp.depth) : 2;
  const direction = sp.direction === 'up' ? 'up' : 'down';
  const environment =
    ['development', 'staging', 'production'].find((e) => e === sp.environment) ?? '';
  const graphQuery = new URLSearchParams({ depth: String(depth), direction });
  if (environment) graphQuery.set('environment', environment);
  const [tenant, d] = await Promise.all([
    loadTenant(tenantId),
    api(ApplicationDetail, `/v1/applications/${encodeURIComponent(applicationId)}`, {
      tenantId,
    }).then(must),
  ]);
  const a = d.application;
  const connections = must(
    await api(ConnectionList, `/v1/companies/${encodeURIComponent(a.companyId)}/connections`, {
      tenantId,
    }),
  ).items.filter((c) => c.status === 'active');
  const write = canCreateProjects(tenant.role);
  const manage = canManageCompanies(tenant.role);
  const graph = await api(
    AssetGraph,
    `/v1/assets/application/${encodeURIComponent(applicationId)}/graph?${graphQuery}`,
    { tenantId },
  );
  // Only the breadcrumb needs the company's name; the page still renders without it.
  const company = await api(Company, `/v1/companies/${encodeURIComponent(a.companyId)}`, {
    tenantId,
  });
  const here = `/t/${tenantId}/a/${applicationId}`;
  const companyHref = `/t/${tenantId}/c/${a.companyId}`;
  return (
    <>
      <RailPlace companyId={a.companyId} label={a.name} section="portfolio" />
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={companyHref}>{company.ok ? company.data.name : 'Company'}</Link> ›{' '}
        <Link href={`${companyHref}/portfolio`}>Portfolio</Link> › <span>{a.name}</span>
      </nav>
      <PageHead
        title={a.name}
        meta={
          <>
            <StatusBadge status={a.lifecycleState} />
            <span className="text-foreground">
              <span className="text-muted-foreground">Product</span> {d.product.name}
            </span>
            <span className="text-foreground">
              <span className="text-muted-foreground">Owning project</span>{' '}
              <Link href={`/t/${tenantId}/p/${d.owningProject.id}`}>{d.owningProject.name}</Link>
            </span>
            <span className="text-foreground">
              <span className="text-muted-foreground">URL name</span> <Mono>{a.slug}</Mono>
            </span>
            <span title="Record version. Edits must start from the latest version.">
              <Mono>v{a.version}</Mono>
            </span>
          </>
        }
        readOnly={write ? undefined : 'Read-only: owners, admins and members make changes.'}
        actions={
          write &&
          tab === 'interfaces' && (
            <FormOverlay
              kind="sheet"
              trigger={
                <>
                  <Plus aria-hidden="true" />
                  New interface
                </>
              }
              variant="default"
              title="New interface"
              description={`Published by ${a.name}.`}
            >
              <ActionForm
                id="iface"
                action={createInterfaceAction.bind(null, tenantId, applicationId)}
                idempotencyKey={randomUUID()}
                submit="Create interface"
                pending="Creating…"
                fields={[
                  {
                    kind: 'text',
                    name: 'name',
                    label: 'Interface name',
                    required: true,
                    maxLength: 200,
                  },
                  {
                    kind: 'text',
                    name: 'slug',
                    label: 'URL name',
                    help: SLUG_HELP,
                    required: true,
                    pattern: SLUG_PATTERN,
                    maxLength: 63,
                  },
                  {
                    kind: 'select',
                    name: 'classification',
                    label: 'Classification',
                    defaultValue: 'internal',
                    options: classifications,
                  },
                  {
                    kind: 'select',
                    name: 'protocol',
                    label: 'Contract protocol (fixed once created)',
                    defaultValue: 'openapi',
                    options: [
                      { value: 'openapi', label: 'OpenAPI (HTTP)' },
                      { value: 'asyncapi', label: 'AsyncAPI (event channels)' },
                      { value: 'json_schema_event', label: 'JSON Schema event' },
                    ],
                  },
                  {
                    kind: 'textarea',
                    name: 'description',
                    label: 'Description',
                    help: 'Optional.',
                    maxLength: 2000,
                  },
                ]}
              />
            </FormOverlay>
          )
        }
      />

      <TabNav
        label="Application sections"
        current={tab}
        href={(k) => (k === 'interfaces' ? here : `${here}?tab=${k}`)}
        tabs={[
          { key: 'interfaces', text: 'Interfaces', count: d.interfaces.length },
          {
            key: 'dependencies',
            text: 'Dependencies',
            count: d.consumedBy.length + d.consumes.length,
          },
          { key: 'repositories', text: 'Repositories', count: d.repositories.length },
          { key: 'releases', text: 'Releases' },
          { key: 'data', text: 'Data', count: d.dataAssets.length },
          { key: 'access', text: 'Access' },
        ]}
      />

      {tab === 'interfaces' && (
        <Section id="ifaces-h" title="Published interfaces" count={d.interfaces.length}>
          {d.interfaces.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">
              This application publishes no interfaces yet. Other teams cannot discover or depend on
              it until one is published.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Interface</TableHead>
                  <TableHead className="max-sm:pr-4">Latest version</TableHead>
                  <TableHead className="max-sm:hidden">Operations</TableHead>
                  <TableHead className="pr-4 max-sm:hidden">Classification</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {d.interfaces.map((i) => {
                  const latest = i.versions[0];
                  return (
                    <TableRow key={i.id}>
                      <TableCell className="pl-4 font-semibold">
                        <Link href={`/t/${tenantId}/i/${i.id}`}>{i.name}</Link>
                        <span className="block text-[13px] whitespace-normal font-normal text-muted-foreground sm:hidden">
                          {latest ? latest.operations.length : 0} operations ·{' '}
                          {label(i.classification)}
                        </span>
                      </TableCell>
                      <TableCell
                        className={`max-sm:pr-4 max-sm:whitespace-normal ${latest ? '' : 'text-muted-foreground'}`}
                      >
                        {latest ? (
                          <Mono>
                            {latest.semanticVersion} ({shortDigest(latest.contractDigest)})
                          </Mono>
                        ) : (
                          'No version published'
                        )}
                      </TableCell>
                      <TableCell className="max-sm:hidden">
                        {latest ? latest.operations.length : 0}
                      </TableCell>
                      <TableCell className="pr-4 max-sm:hidden">
                        {label(i.classification)}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </Section>
      )}

      {tab === 'dependencies' && (
        <div className="grid gap-5">
          <div className="grid gap-5 md:grid-cols-2">
            <Section id="consumers-h" title="Known consumers" count={d.consumedBy.length}>
              <p className="m-0 border-b px-4 py-3 text-muted-foreground">
                Only registered dependencies appear here. An empty list does not prove nothing uses
                this application.
              </p>
              {d.consumedBy.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">No registered consumers.</p>
              ) : (
                <ul className="m-0 list-none divide-y p-0">
                  {d.consumedBy.map((e) => (
                    <li key={e.id} className="px-4 py-2">
                      <Link
                        className="font-semibold"
                        href={`/t/${tenantId}/a/${e.consumerApplicationId}`}
                      >
                        {e.consumerName}
                      </Link>{' '}
                      uses {e.interfaceName} {e.semanticVersion} in {e.environment}{' '}
                      <ProvenanceTag provenance={e.provenance} />
                    </li>
                  ))}
                </ul>
              )}
            </Section>
            <Section id="deps-h" title="Depends on" count={d.consumes.length}>
              {d.consumes.length === 0 ? (
                <p className="m-0 px-4 py-5 text-muted-foreground">No registered dependencies.</p>
              ) : (
                <ul className="m-0 list-none divide-y p-0">
                  {d.consumes.map((e) => (
                    <li key={e.id} className="px-4 py-2">
                      <Link
                        className="font-semibold"
                        href={`/t/${tenantId}/a/${e.providerApplicationId}`}
                      >
                        {e.providerName}
                      </Link>
                      : {e.interfaceName} {e.semanticVersion} in {e.environment}{' '}
                      <ProvenanceTag provenance={e.provenance} />
                    </li>
                  ))}
                </ul>
              )}
            </Section>
          </div>
          <AssetGraphView
            graph={graph.ok ? graph.data : null}
            error={graph.ok ? null : graph.problem.detail}
            depth={depth}
            direction={direction}
            environment={environment}
            tab="dependencies"
          />
        </div>
      )}

      {tab === 'repositories' && (
        <Section
          id="repos-h"
          title="Repositories"
          count={d.repositories.length}
          action={
            write && (
              <FormOverlay trigger="Register repository" size="sm" title="Register repository">
                <ActionForm
                  id="repo"
                  action={registerRepositoryAction.bind(null, tenantId, applicationId)}
                  idempotencyKey={randomUUID()}
                  submit="Register repository"
                  pending="Registering…"
                  fields={[
                    {
                      kind: 'text',
                      name: 'url',
                      label: 'GitHub repository URL',
                      help: 'For example https://github.com/acme/commerce-api',
                      required: true,
                      maxLength: 200,
                    },
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          {d.repositories.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No repositories registered.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {d.repositories.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-2">
                  <span className="min-w-60 flex-1">
                    <a className="font-semibold" href={r.sourceUri} rel="noreferrer noopener">
                      {r.ownerName}/{r.repoName}
                    </a>{' '}
                    <VerificationTag status={r.verificationStatus} />
                    {r.observedAt && (
                      <>
                        {' '}
                        last checked <span className="tabular-nums">{when(r.observedAt)}</span>
                      </>
                    )}
                  </span>
                  {write && connections.length > 0 && r.verificationStatus !== 'verified' && (
                    <FormOverlay
                      trigger={
                        <>
                          Verify on GitHub
                          <span className="sr-only">
                            : {r.ownerName}/{r.repoName}
                          </span>
                        </>
                      }
                      size="sm"
                      title="Verify on GitHub"
                      description={`Checks ${r.ownerName}/${r.repoName} through a GitHub connection.`}
                    >
                      <ActionForm
                        id={`verify-${r.id}`}
                        action={verifyRepositoryAction.bind(null, tenantId, applicationId, r.id)}
                        submit="Verify on GitHub"
                        pending="Checking GitHub…"
                        fields={[
                          {
                            kind: 'select',
                            name: 'connectionId',
                            label: 'Connection',
                            options: connections.map((c) => ({
                              value: c.id,
                              label: `${c.displayName} (${c.accountLogin ?? 'unverified'})`,
                            })),
                          },
                        ]}
                      />
                    </FormOverlay>
                  )}
                  {manage && r.provider === 'github' && r.verificationStatus === 'verified' && (
                    <ActionForm
                      id={`dependabot-${r.id}`}
                      action={syncSecurityAlertsAction.bind(null, tenantId, a.companyId)}
                      submit="Read Dependabot alerts"
                      pending="Reading GitHub…"
                      fields={[{ kind: 'hidden', name: 'repositoryId', value: r.id }]}
                    />
                  )}
                  <MergePolicyControl
                    tenantId={tenantId}
                    applicationId={applicationId}
                    repositoryId={r.id}
                    repositoryName={`${r.ownerName}/${r.repoName}`}
                    manage={manage}
                  />
                  {r.provider === 'github' && (
                    <MergeModeControl
                      tenantId={tenantId}
                      applicationId={applicationId}
                      repositoryId={r.id}
                      repositoryName={`${r.ownerName}/${r.repoName}`}
                      manage={manage}
                    />
                  )}
                  {r.provider === 'github' && (
                    <RequiredChecksControl
                      tenantId={tenantId}
                      applicationId={applicationId}
                      repositoryId={r.id}
                      repositoryName={`${r.ownerName}/${r.repoName}`}
                      manage={manage}
                    />
                  )}
                  {r.provider === 'github' && (
                    <TestProfileControl
                      tenantId={tenantId}
                      applicationId={applicationId}
                      repositoryId={r.id}
                      repositoryName={`${r.ownerName}/${r.repoName}`}
                      manage={manage}
                    />
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {tab === 'releases' && (
        <Releases
          tenantId={tenantId}
          applicationId={applicationId}
          companyId={a.companyId}
          write={write}
          promote={write}
          manage={manage}
          repositories={d.repositories
            .filter((r) => r.provider === 'github')
            .map((r) => ({ id: r.id, name: `${r.ownerName}/${r.repoName}` }))}
          selectedBuild={typeof sp.build === 'string' ? sp.build : undefined}
        />
      )}

      {tab === 'data' && (
        <Section
          id="data-h"
          title="Data assets"
          count={d.dataAssets.length}
          action={
            write && (
              <FormOverlay
                kind="sheet"
                trigger="New data asset"
                size="sm"
                title="New data asset"
                description="The catalog stores what the data is and who owns it, never the records themselves."
              >
                <ActionForm
                  id="data"
                  action={createDataAssetAction.bind(null, tenantId, applicationId)}
                  idempotencyKey={randomUUID()}
                  submit="Register data asset"
                  pending="Registering…"
                  fields={[
                    {
                      kind: 'text',
                      name: 'name',
                      label: 'Data asset name',
                      required: true,
                      maxLength: 200,
                    },
                    {
                      kind: 'text',
                      name: 'slug',
                      label: 'URL name',
                      help: SLUG_HELP,
                      required: true,
                      pattern: SLUG_PATTERN,
                      maxLength: 63,
                    },
                    {
                      kind: 'select',
                      name: 'classification',
                      label: 'Classification',
                      defaultValue: 'internal',
                      options: classifications,
                    },
                    {
                      kind: 'checkboxes',
                      name: 'supportedAccessMethods',
                      label: 'Supported access',
                      defaultValues: ['api'],
                      options: [
                        { value: 'api', label: 'Published API' },
                        { value: 'event', label: 'Events' },
                        { value: 'read_replica', label: 'Read replica' },
                        { value: 'export', label: 'Export' },
                      ],
                    },
                    {
                      kind: 'text',
                      name: 'schemaRef',
                      label: 'Schema reference',
                      help: 'Optional. Where the schema is defined.',
                      maxLength: 500,
                    },
                  ]}
                />
              </FormOverlay>
            )
          }
        >
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            The catalog stores what the data is and who owns it, never the records themselves.
          </p>
          {d.dataAssets.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No data assets registered.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {d.dataAssets.map((x) => (
                <li key={x.id} className="px-4 py-2">
                  <strong>{x.name}</strong> ({label(x.classification)}), access by{' '}
                  {x.supportedAccessMethods.join(', ').replace('_', ' ')}
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      {tab === 'access' && (
        <AccessGrants
          tenantId={tenantId}
          applicationId={applicationId}
          interfaces={[
            ...new Map(
              d.consumes.map((e) => [e.interfaceId, { id: e.interfaceId, name: e.interfaceName }]),
            ).values(),
          ]}
          write={write}
          manage={manage}
        />
      )}
    </>
  );
}
