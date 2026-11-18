import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ApplicationDetail, AssetGraph, ConnectionList } from '@aicos/contracts';
import { AssetGraphView } from '@/components/asset-graph';
import { VersionStamp, label, when } from '@/components/chrome';
import { ProvenanceTag, VerificationTag, shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { SLUG_HELP, SLUG_PATTERN } from '@/components/fields';
import {
  createDataAssetAction,
  createInterfaceAction,
  registerRepositoryAction,
} from '@/app/catalog-actions';
import { verifyRepositoryAction } from '@/app/engineering-actions';
import { syncSecurityAlertsAction } from '@/app/incident-actions';
import { AccessGrants } from '@/components/reuse-bits';
import { Releases } from '@/components/releases';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Application' };

export const dynamic = 'force-dynamic';

const classifications = ['public', 'internal', 'confidential', 'restricted'].map((v) => ({
  value: v,
  label: label(v),
}));

export default async function ApplicationRecord({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; applicationId: string }>;
  searchParams: Promise<{ depth?: string; direction?: string; environment?: string }>;
}) {
  const { tenantId, applicationId } = await params;
  const sp = await searchParams;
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
  const graph = await api(
    AssetGraph,
    `/v1/assets/application/${encodeURIComponent(applicationId)}/graph?${graphQuery}`,
    { tenantId },
  );
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/c/${a.companyId}/portfolio`}>Portfolio</Link>
      </p>
      <div className="record-head">
        <div>
          <h1>{a.name}</h1>
          <dl className="kv">
            <dt>Product</dt>
            <dd>{d.product.name}</dd>
            <dt>Owning project</dt>
            <dd>
              <Link href={`/t/${tenantId}/p/${d.owningProject.id}`}>{d.owningProject.name}</Link>
            </dd>
            <dt>Lifecycle</dt>
            <dd>{label(a.lifecycleState)}</dd>
            <dt>URL name</dt>
            <dd>{a.slug}</dd>
          </dl>
        </div>
        <VersionStamp version={a.version} />
      </div>

      <section className="section" aria-labelledby="ifaces-h">
        <h2 id="ifaces-h">Published interfaces</h2>
        {d.interfaces.length === 0 ? (
          <p className="empty">
            This application publishes no interfaces yet. Other teams cannot discover or depend on
            it until one is published.
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Interface</th>
                  <th scope="col">Latest version</th>
                  <th scope="col">Operations</th>
                  <th scope="col">Classification</th>
                </tr>
              </thead>
              <tbody>
                {d.interfaces.map((i) => {
                  const latest = i.versions[0];
                  return (
                    <tr key={i.id}>
                      <td>
                        <Link href={`/t/${tenantId}/i/${i.id}`}>{i.name}</Link>
                      </td>
                      <td>
                        {latest
                          ? `${latest.semanticVersion} (${shortDigest(latest.contractDigest)})`
                          : 'No version published'}
                      </td>
                      <td>{latest ? latest.operations.length : 0}</td>
                      <td>{label(i.classification)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="grid-2">
        <section className="section" aria-labelledby="consumers-h">
          <h2 id="consumers-h">Known consumers</h2>
          <p className="coverage">
            Only registered dependencies appear here. An empty list does not prove nothing uses this
            application.
          </p>
          {d.consumedBy.length === 0 ? (
            <p className="empty">No registered consumers.</p>
          ) : (
            <ul>
              {d.consumedBy.map((e) => (
                <li key={e.id}>
                  <Link href={`/t/${tenantId}/a/${e.consumerApplicationId}`}>{e.consumerName}</Link>{' '}
                  uses {e.interfaceName} {e.semanticVersion} in {e.environment}{' '}
                  <ProvenanceTag provenance={e.provenance} />
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className="section" aria-labelledby="deps-h">
          <h2 id="deps-h">Depends on</h2>
          {d.consumes.length === 0 ? (
            <p className="empty">No registered dependencies.</p>
          ) : (
            <ul>
              {d.consumes.map((e) => (
                <li key={e.id}>
                  <Link href={`/t/${tenantId}/a/${e.providerApplicationId}`}>{e.providerName}</Link>
                  : {e.interfaceName} {e.semanticVersion} in {e.environment}{' '}
                  <ProvenanceTag provenance={e.provenance} />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className="section" aria-labelledby="repos-h">
        <h2 id="repos-h">Repositories</h2>
        {d.repositories.length === 0 ? (
          <p className="empty">No repositories registered.</p>
        ) : (
          <ul>
            {d.repositories.map((r) => (
              <li key={r.id}>
                <a href={r.sourceUri} rel="noreferrer noopener">
                  {r.ownerName}/{r.repoName}
                </a>{' '}
                <VerificationTag status={r.verificationStatus} />
                {r.observedAt ? ` last checked ${when(r.observedAt)}` : ''}
                {write && connections.length > 0 && r.verificationStatus !== 'verified' && (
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
                )}
                {canManageCompanies(tenant.role) &&
                  r.provider === 'github' &&
                  r.verificationStatus === 'verified' && (
                    <ActionForm
                      id={`dependabot-${r.id}`}
                      action={syncSecurityAlertsAction.bind(null, tenantId, a.companyId)}
                      submit="Read Dependabot alerts"
                      pending="Reading GitHub…"
                      fields={[{ kind: 'hidden', name: 'repositoryId', value: r.id }]}
                    />
                  )}
              </li>
            ))}
          </ul>
        )}
        {write && (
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
        )}
      </section>

      <Releases
        tenantId={tenantId}
        applicationId={applicationId}
        companyId={a.companyId}
        write={write}
        promote={write}
        manage={canManageCompanies(tenant.role)}
      />

      <AssetGraphView
        graph={graph.ok ? graph.data : null}
        error={graph.ok ? null : graph.problem.detail}
        depth={depth}
        direction={direction}
        environment={environment}
      />

      <section className="section" aria-labelledby="data-h">
        <h2 id="data-h">Data assets</h2>
        <p className="coverage">
          The catalog stores what the data is and who owns it, never the records themselves.
        </p>
        {d.dataAssets.length === 0 ? (
          <p className="empty">No data assets registered.</p>
        ) : (
          <ul>
            {d.dataAssets.map((x) => (
              <li key={x.id}>
                <strong>{x.name}</strong> ({label(x.classification)}), access by{' '}
                {x.supportedAccessMethods.join(', ').replace('_', ' ')}
              </li>
            ))}
          </ul>
        )}
      </section>

      {write && (
        <div className="grid-2">
          <section className="section" aria-labelledby="new-iface-h">
            <h2 id="new-iface-h">New interface</h2>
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
          </section>
          <section className="section" aria-labelledby="new-data-h">
            <h2 id="new-data-h">New data asset</h2>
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
          </section>
        </div>
      )}
      <AccessGrants
        tenantId={tenantId}
        applicationId={applicationId}
        interfaces={[
          ...new Map(
            d.consumes.map((e) => [e.interfaceId, { id: e.interfaceId, name: e.interfaceName }]),
          ).values(),
        ]}
        write={write}
        manage={canManageCompanies(tenant.role)}
      />
    </>
  );
}
