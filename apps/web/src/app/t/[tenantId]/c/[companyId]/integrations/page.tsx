import { randomUUID } from 'node:crypto';
import {
  Company,
  ConnectionList,
  EventDeliveryList,
  EventSubscriptionList,
} from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { DeliveryLog } from '@/components/deliveries';
import { ActionForm } from '@/components/action-form';
import {
  createConnectionAction,
  reconcileAction,
  verifyConnectionAction,
} from '@/app/engineering-actions';
import {
  createIntegrationAction,
  createSubscriptionAction,
  requestExportAction,
  revokeConnectionAction,
  revokeSubscriptionAction,
  setToolPolicyAction,
} from '@/app/integration-actions';
import { SectionTitle } from '@/components/catalog-bits';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Integrations' };

export const dynamic = 'force-dynamic';

export default async function Integrations({
  params,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
}) {
  const { tenantId, companyId } = await params;
  const t = { tenantId };
  const [tenant, company, conns, subs] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${encodeURIComponent(companyId)}`, t).then(must),
    api(ConnectionList, `/v1/companies/${encodeURIComponent(companyId)}/connections`, t).then(must),
    api(
      EventSubscriptionList,
      `/v1/companies/${encodeURIComponent(companyId)}/event-subscriptions`,
      t,
    ).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const owner = tenant.role === 'owner';
  const logs = new Map(
    await Promise.all(
      subs.items.map(
        async (s) =>
          [
            s.id,
            await api(
              EventDeliveryList,
              `/v1/event-subscriptions/${encodeURIComponent(s.id)}/deliveries`,
              t,
            ),
          ] as const,
      ),
    ),
  );
  const github = conns.items.filter((c) => c.provider === 'github');
  const others = conns.items.filter((c) => c.provider !== 'github');
  const kind = {
    github: 'GitHub',
    http: 'REST API',
    mcp: 'MCP server',
    postgres: 'PostgreSQL (read-only)',
  };
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Integrations"
      />
      <p className="hint">
        Connections let the platform read repositories and open pull requests. A connection stores
        only a reference to a credential (for example <code>env:GITHUB_TOKEN</code>). The credential
        itself stays with the server process that uses it.
      </p>
      <section className="section" aria-labelledby="conns-h">
        <h2 id="conns-h">GitHub connections</h2>
        {github.length === 0 ? (
          <p className="empty">No connections yet.</p>
        ) : (
          github.map((c) => (
            <div key={c.id} className="conn">
              <h3>{c.displayName}</h3>
              <dl className="kv">
                <dt>Status</dt>
                <dd>
                  <span
                    className={`tag ${c.status === 'active' ? 'tag-verified' : c.status === 'failed' ? 'tag-stale' : ''}`}
                  >
                    {label(c.status)}
                  </span>
                </dd>
                <dt>Credential</dt>
                <dd>
                  <code>{c.credentialRef}</code>
                </dd>
                <dt>Signed in as</dt>
                <dd>{c.accountLogin ?? 'Not verified'}</dd>
                <dt>Last checked</dt>
                <dd>{c.lastVerifiedAt ? when(c.lastVerifiedAt) : 'Never'}</dd>
                {c.lastError && (
                  <>
                    <dt>Last error</dt>
                    <dd>{c.lastError}</dd>
                  </>
                )}
                <dt>Webhooks</dt>
                <dd>
                  {c.webhookSecretRef
                    ? `Signed with ${c.webhookSecretRef}; deliver to /webhooks/github/${c.id}`
                    : 'Not configured'}
                </dd>
              </dl>
              {manage && (
                <ActionForm
                  id={`verify-${c.id}`}
                  action={verifyConnectionAction.bind(null, tenantId, companyId, c.id)}
                  submit="Verify with GitHub"
                  pending="Checking…"
                  fields={[]}
                />
              )}
            </div>
          ))
        )}
      </section>
      <section className="section" aria-labelledby="int-h">
        <h2 id="int-h">REST, MCP and database connections</h2>
        <p className="hint">
          Agents may use a connection only when it is granted to them (tool ids{' '}
          <code>http:&lt;alias&gt;</code> and <code>mcp:&lt;alias&gt;:&lt;tool&gt;</code>). Reads
          run directly; writes and MCP tools not marked read-only become approval requests. Database
          connections run read-only queries; exports need an approval.
        </p>
        {others.length === 0 ? (
          <p className="empty">No REST, MCP or database connections yet.</p>
        ) : (
          others.map((c) => (
            <div key={c.id} className="conn">
              <h3>
                {c.displayName} <code>{c.alias}</code>
              </h3>
              <dl className="kv">
                <dt>Kind</dt>
                <dd>{kind[c.provider]}</dd>
                <dt>Status</dt>
                <dd>
                  <span
                    className={`tag ${c.status === 'active' ? 'tag-verified' : c.status === 'failed' || c.status === 'revoked' ? 'tag-stale' : ''}`}
                  >
                    {label(c.status)}
                  </span>
                </dd>
                {c.provider !== 'postgres' && (
                  <>
                    <dt>Target</dt>
                    <dd>
                      <code>{String(c.config.baseUrl ?? c.config.endpointUrl ?? '')}</code>
                    </dd>
                  </>
                )}
                {c.provider === 'http' && (
                  <>
                    <dt>Allowed paths</dt>
                    <dd>{(c.config.allowedPaths as string[] | undefined)?.join(', ')}</dd>
                  </>
                )}
                <dt>Credential</dt>
                <dd>{c.credentialRef ? <code>{c.credentialRef}</code> : 'None'}</dd>
                <dt>Private network</dt>
                <dd>{c.allowPrivateNetwork ? 'Allowed by an owner' : 'Not allowed'}</dd>
                <dt>Reached as</dt>
                <dd>{c.accountLogin ?? 'Not verified'}</dd>
                <dt>Last checked</dt>
                <dd>{c.lastVerifiedAt ? when(c.lastVerifiedAt) : 'Never'}</dd>
                {c.lastError && (
                  <>
                    <dt>Last error</dt>
                    <dd>{c.lastError}</dd>
                  </>
                )}
                {c.provider === 'mcp' && (
                  <>
                    <dt>Tools</dt>
                    <dd>
                      {c.tools.length
                        ? c.tools
                            .map(
                              (x) => `${x.name} (${x.readOnly ? 'read-only' : 'needs approval'})`,
                            )
                            .join('; ')
                        : 'None discovered yet'}
                    </dd>
                  </>
                )}
              </dl>
              {manage && c.status !== 'revoked' && (
                <ActionForm
                  id={`verify-${c.id}`}
                  action={verifyConnectionAction.bind(null, tenantId, companyId, c.id)}
                  submit="Verify connection"
                  pending="Checking…"
                  fields={[]}
                />
              )}
              {manage && c.provider === 'mcp' && c.status !== 'revoked' && c.tools.length > 0 && (
                <ActionForm
                  id={`tools-${c.id}`}
                  action={setToolPolicyAction.bind(null, tenantId, companyId, c.id, c.version)}
                  submit="Save read-only tools"
                  pending="Saving…"
                  fields={[
                    {
                      kind: 'checkboxes',
                      name: 'readOnlyTools',
                      label: 'Read-only tools (run without approval)',
                      options: c.tools.map((x) => ({ value: x.name, label: x.name })),
                      defaultValues: c.tools.filter((x) => x.readOnly).map((x) => x.name),
                    },
                  ]}
                />
              )}
              {c.provider === 'postgres' && c.status === 'active' && tenant.role !== 'auditor' && (
                <ActionForm
                  id={`export-${c.id}`}
                  action={requestExportAction.bind(null, tenantId, c.id)}
                  idempotencyKey={randomUUID()}
                  submit="Request export"
                  pending="Requesting…"
                  fields={[
                    {
                      kind: 'textarea',
                      name: 'query',
                      label: 'Query (one SELECT or WITH statement)',
                      maxLength: 2000,
                      code: true,
                    },
                    {
                      kind: 'text',
                      name: 'reason',
                      label: 'Reason',
                      required: true,
                      maxLength: 2000,
                    },
                  ]}
                />
              )}
              {manage && c.status !== 'revoked' && (
                <ActionForm
                  id={`revoke-${c.id}`}
                  confirm={{
                    title: 'Revoke this connection?',
                    description:
                      'Anything that uses it stops working at once. A revoked connection cannot be restored.',
                    action: 'Revoke connection',
                  }}
                  destructive
                  action={revokeConnectionAction.bind(null, tenantId, companyId, c.id, c.version)}
                  submit="Revoke"
                  pending="Revoking…"
                  fields={[]}
                />
              )}
            </div>
          ))
        )}
      </section>
      <section className="section" aria-labelledby="subs-h">
        <h2 id="subs-h">Event subscriptions</h2>
        <p className="hint">
          Events of this company are sent as signed HTTPS POSTs (header{' '}
          <code>X-AICOS-Signature</code>: HMAC-SHA256 over the timestamp and body). Failed
          deliveries are retried up to 8 times, then dead-lettered. Owners and admins can retry a
          dead-lettered event from its delivery log once the receiver is fixed.
        </p>
        {subs.items.length === 0 ? (
          <p className="empty">No event subscriptions.</p>
        ) : (
          subs.items.map((s) => (
            <div key={s.id} className="conn">
              <h3>{s.name}</h3>
              <dl className="kv">
                <dt>Status</dt>
                <dd>{label(s.status)}</dd>
                <dt>Events</dt>
                <dd>{s.eventTypes.join(', ')}</dd>
                <dt>Target</dt>
                <dd>
                  <code>{s.targetUrl}</code>
                </dd>
                <dt>Signing secret</dt>
                <dd>
                  <code>{s.secretRef}</code>
                </dd>
                <dt>Deliveries</dt>
                <dd>
                  {s.deliveries.delivered} delivered, {s.deliveries.failed} failed attempts,{' '}
                  {s.deliveries.deadLettered} dead-lettered
                </dd>
              </dl>
              <details>
                <summary>Delivery log for {s.name}</summary>
                {(() => {
                  const log = logs.get(s.id);
                  if (!log || !log.ok)
                    return (
                      <p className="notice error">
                        {log && !log.ok ? log.problem.detail : 'The delivery log is unavailable.'}
                      </p>
                    );
                  return (
                    <DeliveryLog
                      tenantId={tenantId}
                      companyId={companyId}
                      subscriptionId={s.id}
                      name={s.name}
                      items={log.data.items}
                      canRetry={manage && s.status === 'active'}
                    />
                  );
                })()}
              </details>
              {manage && s.status === 'active' && (
                <ActionForm
                  id={`revoke-sub-${s.id}`}
                  confirm={{
                    title: 'Revoke this subscription?',
                    description:
                      'Events stop being delivered to it. A revoked subscription cannot be restored.',
                    action: 'Revoke subscription',
                  }}
                  destructive
                  action={revokeSubscriptionAction.bind(null, tenantId, companyId, s.id, s.version)}
                  submit="Revoke subscription"
                  pending="Revoking…"
                  fields={[]}
                />
              )}
            </div>
          ))
        )}
      </section>
      {manage && github.length > 0 && (
        <section className="section" aria-labelledby="recon-h">
          <h2 id="recon-h">Refresh from GitHub</h2>
          <p className="hint">
            Re-reads pull requests that a webhook marked as changed or that were last seen over an
            hour ago, and re-checks repositories last verified over a day ago.
          </p>
          <ActionForm
            id="reconcile"
            action={reconcileAction.bind(null, tenantId, companyId)}
            submit="Refresh now"
            pending="Checking GitHub…"
            fields={[]}
          />
        </section>
      )}
      {manage && (
        <section className="section" aria-labelledby="new-conn-h">
          <h2 id="new-conn-h">New GitHub connection</h2>
          <ActionForm
            id="conn"
            action={createConnectionAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Add connection"
            pending="Adding…"
            fields={[
              {
                kind: 'text',
                name: 'displayName',
                label: 'Name',
                required: true,
                maxLength: 200,
                defaultValue: 'GitHub',
              },
              {
                kind: 'text',
                name: 'credentialRef',
                label: 'Credential reference',
                help: 'env:NAME of a variable that holds a GitHub token on the API and worker servers. Never paste the token itself.',
                required: true,
                maxLength: 70,
                defaultValue: 'env:GITHUB_TOKEN',
              },
              {
                kind: 'text',
                name: 'webhookSecretRef',
                label: 'Webhook secret reference',
                help: 'Optional. env:NAME of the webhook signing secret.',
                maxLength: 70,
              },
            ]}
          />
        </section>
      )}
      {manage && (
        <section className="section" aria-labelledby="new-int-h">
          <h2 id="new-int-h">New REST, MCP or database connection</h2>
          <ActionForm
            id="integration"
            action={createIntegrationAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Add integration"
            pending="Adding…"
            fields={[
              {
                kind: 'select',
                name: 'provider',
                label: 'Kind',
                options: [
                  { value: 'http', label: 'REST API' },
                  { value: 'mcp', label: 'MCP server' },
                  { value: 'postgres', label: 'PostgreSQL (read-only)' },
                ],
              },
              {
                kind: 'text',
                name: 'alias',
                label: 'Alias',
                help: 'Lowercase letters, digits and dashes; names the tools, e.g. http:orders.',
                required: true,
                maxLength: 31,
              },
              { kind: 'text', name: 'displayName', label: 'Name', required: true, maxLength: 200 },
              {
                kind: 'text',
                name: 'url',
                label: 'Base URL or MCP endpoint',
                help: 'https. Not used for PostgreSQL (the connection string is the credential).',
                maxLength: 500,
              },
              {
                kind: 'textarea',
                name: 'allowedPaths',
                label: 'Allowed paths (REST)',
                help: 'One per line, below the base URL: * is one segment, a trailing ** the rest.',
                maxLength: 4000,
              },
              {
                kind: 'text',
                name: 'credentialRef',
                label: 'Credential reference',
                help: 'env:NAME holding a bearer token, or the PostgreSQL connection string. Required for PostgreSQL.',
                maxLength: 70,
              },
              ...(owner
                ? [
                    {
                      kind: 'checkboxes' as const,
                      name: 'allowPrivateNetwork',
                      label: 'Network',
                      options: [
                        {
                          value: 'yes',
                          label: 'Allow private and loopback addresses (owners only)',
                        },
                      ],
                    },
                  ]
                : []),
            ]}
          />
        </section>
      )}
      {manage && (
        <section className="section" aria-labelledby="new-sub-h">
          <h2 id="new-sub-h">New event subscription</h2>
          <ActionForm
            id="subscription"
            action={createSubscriptionAction.bind(null, tenantId, companyId)}
            idempotencyKey={randomUUID()}
            submit="Subscribe"
            pending="Subscribing…"
            fields={[
              { kind: 'text', name: 'name', label: 'Name', required: true, maxLength: 100 },
              {
                kind: 'textarea',
                name: 'eventTypes',
                label: 'Event types',
                help: 'One per line, e.g. ConnectionCreated, ApprovalRequested.',
                maxLength: 3000,
              },
              {
                kind: 'text',
                name: 'targetUrl',
                label: 'Target URL (https)',
                required: true,
                maxLength: 500,
              },
              {
                kind: 'text',
                name: 'secretRef',
                label: 'Signing secret reference',
                help: 'vault:NAME for a secret on the Secrets page, or env:NAME in this organization’s namespace.',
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
