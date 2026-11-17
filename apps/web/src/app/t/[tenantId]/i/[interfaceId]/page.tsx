import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import { ApplicationDetail, ApplicationPage, InterfaceDetail } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { declareConsumerAction, publishVersionAction } from '@/app/catalog-actions';
import { ChangeProposals } from '@/components/reuse-bits';
import { VersionLifecycle } from '@/components/portfolio-bits';
import { api } from '@/server/api';
import { canCreateProjects, canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Interface' };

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
}: {
  params: Promise<{ tenantId: string; interfaceId: string }>;
}) {
  const { tenantId, interfaceId } = await params;
  const t = { tenantId };
  const [tenant, i] = await Promise.all([
    loadTenant(tenantId),
    api(InterfaceDetail, `/v1/interfaces/${encodeURIComponent(interfaceId)}`, t).then(must),
  ]);
  const owner = must(
    await api(ApplicationDetail, `/v1/applications/${encodeURIComponent(i.applicationId)}`, t),
  );
  const apps = must(
    await api(
      ApplicationPage,
      `/v1/companies/${encodeURIComponent(owner.application.companyId)}/applications?limit=100`,
      t,
    ),
  );
  const latest = i.versions[0];
  const write = canCreateProjects(tenant.role);
  const consumers = apps.items.filter((a) => a.id !== i.applicationId);
  const protocol = PROTOCOL[i.protocol];
  return (
    <>
      <p>
        <Link href={`/t/${tenantId}/a/${i.applicationId}`}>{i.applicationName}</Link>
      </p>
      <h1>{i.name}</h1>
      <p className="record-meta">
        {protocol.name} interface owned by {i.applicationName}, classified{' '}
        {label(i.classification)}
      </p>

      <section className="section" aria-labelledby="versions-h">
        <h2 id="versions-h">Published versions</h2>
        <p className="coverage">
          Published versions are immutable. The digest identifies the exact contract content.
        </p>
        {i.versions.length === 0 ? (
          <p className="empty">Nothing published yet. Publish the first version below.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">Version</th>
                  <th scope="col">Digest</th>
                  <th scope="col">Environments</th>
                  <th scope="col">Required scopes</th>
                  <th scope="col">Published</th>
                  <th scope="col">Lifecycle</th>
                </tr>
              </thead>
              <tbody>
                {i.versions.map((v) => (
                  <tr key={v.id}>
                    <td>{v.semanticVersion}</td>
                    <td className="digest" title={v.contractDigest}>
                      {shortDigest(v.contractDigest)}
                    </td>
                    <td>{v.environments.map(label).join(', ')}</td>
                    <td>{v.requiredScopes.length ? v.requiredScopes.join(', ') : 'None'}</td>
                    <td>{when(v.publishedAt)}</td>
                    <td>
                      {label(v.lifecycle)}
                      {v.sunsetDate && v.lifecycle === 'deprecated' && `, sunset ${v.sunsetDate}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {latest && (
        <section className="section" aria-labelledby="ops-h">
          <h2 id="ops-h">Operations in {latest.semanticVersion}</h2>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th scope="col">{protocol.method}</th>
                  <th scope="col">{protocol.path}</th>
                  <th scope="col">Operation</th>
                </tr>
              </thead>
              <tbody>
                {latest.operations.map((o) => (
                  <tr key={`${o.method} ${o.path}`}>
                    <td>{o.method}</td>
                    <td>
                      <code>{o.path}</code>
                    </td>
                    <td>{o.summary ?? o.operationId ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {write && (
        <div className="grid-2">
          <section className="section" aria-labelledby="publish-h">
            <h2 id="publish-h">Publish a version</h2>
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
                {
                  kind: 'text',
                  name: 'changeProposalId',
                  label: 'Approved change proposal',
                  help: 'Required when the change is breaking or cannot be classified. Paste the id of an approved proposal for exactly this contract.',
                  maxLength: 36,
                },
                {
                  kind: 'textarea',
                  name: 'contract',
                  label: protocol.document,
                  help: protocol.help,
                  code: true,
                  maxLength: 1_000_000,
                },
              ]}
            />
          </section>
          {latest && consumers.length > 0 && (
            <section className="section" aria-labelledby="consumer-h">
              <h2 id="consumer-h">Record a consumer</h2>
              <p className="hint">
                Declare that another application in this company uses a published version. Declared
                dependencies count as known consumers when this interface changes.
              </p>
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
            </section>
          )}
        </div>
      )}
      {i.versions.length > 0 && (
        <VersionLifecycle
          tenantId={tenantId}
          companyId={owner.application.companyId}
          interfaceId={interfaceId}
          versions={i.versions}
          write={write}
          manage={canManageCompanies(tenant.role)}
        />
      )}
      <ChangeProposals
        tenantId={tenantId}
        interfaceId={interfaceId}
        write={write}
        manage={canManageCompanies(tenant.role)}
      />
    </>
  );
}
