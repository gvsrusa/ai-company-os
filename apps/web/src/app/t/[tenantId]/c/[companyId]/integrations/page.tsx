import Link from 'next/link';
import { randomUUID } from 'node:crypto';
import {
  Company,
  ConnectionList,
  EventDeliveryList,
  EventSubscriptionList,
} from '@aicos/contracts';
import { GitBranch, Plus, Webhook } from 'lucide-react';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge, TabNav } from '@/components/bits';
import { FormOverlay } from '@/components/overlay';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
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
import { repositoryRowHref } from '@/components/setup-actions';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';
import { Paged } from '@/components/paged';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Integrations' };

export const dynamic = 'force-dynamic';

const TABS = ['connections', 'subscriptions'] as const;

export default async function Integrations({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ tab?: string; application?: string; repository?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const asked = sp.tab;
  // ADR-0163: arrived from a GitHub repository that needs a connection to be verified: the way
  // back to that repository's row (ids only, so the link stays on this tenant's pages).
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const back =
    sp.application && sp.repository && uuid.test(sp.application) && uuid.test(sp.repository)
      ? repositoryRowHref(`/t/${tenantId}`, sp.application, sp.repository)
      : null;
  const tab = TABS.find((x) => x === asked) ?? 'connections';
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
  const here = `/t/${tenantId}/c/${companyId}/integrations`;
  const plus = (text: string) => (
    <>
      <Plus aria-hidden="true" />
      {text}
    </>
  );
  // Each dialog opens from its section head and from the section's empty state.
  const newGithub = (text: string) => (
    <FormOverlay kind="sheet" trigger={plus(text)} size="sm" title="New GitHub connection">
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
    </FormOverlay>
  );
  const newIntegration = (text: string) => (
    <FormOverlay
      kind="sheet"
      trigger={
        <>
          <Plus aria-hidden="true" />
          {text}
          <span className="sr-only">: REST, MCP or database</span>
        </>
      }
      size="sm"
      title="New REST, MCP or database connection"
    >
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
          {
            kind: 'text',
            name: 'displayName',
            label: 'Name',
            required: true,
            maxLength: 200,
          },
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
    </FormOverlay>
  );
  const newSubscription = (text: string) => (
    <FormOverlay kind="sheet" trigger={plus(text)} size="sm" title="New event subscription">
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
    </FormOverlay>
  );
  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Integrations"
        lede={
          <>
            Connections to repositories and tools. Each stores a reference to a credential (such as{' '}
            <Mono>env:GITHUB_TOKEN</Mono>), never the credential itself.
          </>
        }
        readOnly={
          manage
            ? undefined
            : 'Read-only: owners and admins manage connections and event subscriptions.'
        }
      />
      <TabNav
        label="Integration sections"
        current={tab}
        href={(k) => (k === 'connections' ? here : `${here}?tab=${k}`)}
        tabs={[
          { key: 'connections', text: 'Connections', count: conns.items.length },
          { key: 'subscriptions', text: 'Event subscriptions', count: subs.items.length },
        ]}
      />

      {tab === 'connections' && back && (
        <p className="notice" role="note">
          {github.some((c) => c.status === 'active')
            ? 'A GitHub connection is active. '
            : 'Add a GitHub connection and verify it, then go back to verify the repository. '}
          <Link href={back}>Back to the repository to verify it</Link>
        </p>
      )}
      {tab === 'connections' && (
        <div className="grid gap-5">
          <Section
            id="conns-h"
            title="GitHub connections"
            action={manage && github.length > 0 && newGithub('New GitHub connection')}
          >
            {github.length === 0 ? (
              <Empty>
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <GitBranch aria-hidden="true" />
                  </EmptyMedia>
                  <EmptyTitle>No GitHub connections yet.</EmptyTitle>
                </EmptyHeader>
                {manage && <EmptyContent>{newGithub('New GitHub connection')}</EmptyContent>}
              </Empty>
            ) : (
              <Paged
                label="GitHub connections"
                className="m-0 list-none divide-y p-0"
                rows={github.map((c) => ({
                  key: c.id,
                  text: c.displayName,
                  node: (
                    <li key={c.id} className="px-4 py-4">
                      <h3 className="m-0 mb-3 flex flex-wrap items-center gap-2 text-base font-semibold">
                        {c.displayName}
                        <StatusBadge status={c.status} />
                      </h3>
                      <dl className="kv">
                        <dt>Credential</dt>
                        <dd>
                          <Mono>{c.credentialRef}</Mono>
                        </dd>
                        <dt>Signed in as</dt>
                        <dd>{c.accountLogin ?? 'Not verified'}</dd>
                        <dt>Last checked</dt>
                        <dd>
                          {c.lastVerifiedAt ? (
                            <span className="tabular-nums">{when(c.lastVerifiedAt)}</span>
                          ) : (
                            'Never'
                          )}
                        </dd>
                        {c.lastError && (
                          <>
                            <dt>Last error</dt>
                            <dd>{c.lastError}</dd>
                          </>
                        )}
                        <dt>Webhooks</dt>
                        <dd>
                          {c.webhookSecretRef ? (
                            <>
                              Signed with <Mono>{c.webhookSecretRef}</Mono>; deliver to{' '}
                              <Mono>/webhooks/github/{c.id}</Mono>
                            </>
                          ) : (
                            'Not configured'
                          )}
                        </dd>
                      </dl>
                      {manage && c.status !== 'revoked' && (
                        <div
                          role="group"
                          aria-label={`Actions for ${c.displayName}`}
                          className="mt-3 flex flex-wrap items-start gap-2"
                        >
                          <ActionForm
                            id={`verify-${c.id}`}
                            action={verifyConnectionAction.bind(null, tenantId, companyId, c.id)}
                            submit={
                              <>
                                Verify with GitHub<span className="sr-only">: {c.displayName}</span>
                              </>
                            }
                            pending="Checking…"
                            fields={[]}
                          />
                          <ActionForm
                            id={`revoke-${c.id}`}
                            confirm={{
                              title: 'Revoke this connection?',
                              description:
                                'Anything that uses it stops working at once. A revoked connection cannot be restored.',
                              action: 'Revoke connection',
                            }}
                            destructive
                            action={revokeConnectionAction.bind(
                              null,
                              tenantId,
                              companyId,
                              c.id,
                              c.version,
                            )}
                            submit={
                              <>
                                Revoke<span className="sr-only">: {c.displayName}</span>
                              </>
                            }
                            pending="Revoking…"
                            fields={[]}
                          />
                        </div>
                      )}
                    </li>
                  ),
                }))}
              />
            )}
          </Section>

          {manage && github.some((c) => c.status === 'active') && (
            <Section id="recon-h" title="Refresh from GitHub">
              <div className="px-4 py-4">
                <p className="mt-0 mb-3 max-w-[68ch] text-muted-foreground">
                  Re-reads pull requests that a webhook marked as changed or that were last seen
                  over an hour ago, and re-checks repositories last verified over a day ago.
                </p>
                <ActionForm
                  id="reconcile"
                  action={reconcileAction.bind(null, tenantId, companyId)}
                  submit="Refresh now"
                  secondary
                  pending="Checking GitHub…"
                  fields={[]}
                />
              </div>
            </Section>
          )}

          <Section
            id="int-h"
            title="REST, MCP and database connections"
            action={manage && newIntegration('New connection')}
          >
            <p className="m-0 border-b px-4 py-3 text-muted-foreground">
              Agents may use a connection only when it is granted to them (tool ids{' '}
              <Mono>http:&lt;alias&gt;</Mono> and <Mono>mcp:&lt;alias&gt;:&lt;tool&gt;</Mono>).
              Reads run directly; writes and MCP tools not marked read-only become approval
              requests. Database connections run read-only queries; exports need an approval.
            </p>
            {others.length === 0 ? (
              <p className="m-0 px-4 py-5 text-muted-foreground">
                No REST, MCP or database connections yet.
              </p>
            ) : (
              <Paged
                label="connections"
                className="m-0 list-none divide-y p-0"
                rows={others.map((c) => {
                  const canExport =
                    c.provider === 'postgres' && c.status === 'active' && tenant.role !== 'auditor';
                  const live = manage && c.status !== 'revoked';
                  return {
                    key: c.id,
                    text: `${c.displayName} ${c.provider}`,
                    node: (
                      <li key={c.id} className="px-4 py-4">
                        <h3 className="m-0 mb-3 flex flex-wrap items-center gap-2 text-base font-semibold">
                          {c.displayName}
                          <span className="font-normal">
                            <Mono>{c.alias}</Mono>
                          </span>
                          <StatusBadge status={c.status} />
                        </h3>
                        <dl className="kv">
                          <dt>Kind</dt>
                          <dd>{kind[c.provider]}</dd>
                          {c.provider !== 'postgres' && (
                            <>
                              <dt>Target</dt>
                              <dd>
                                <Mono>
                                  {String(c.config.baseUrl ?? c.config.endpointUrl ?? '')}
                                </Mono>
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
                          <dd>{c.credentialRef ? <Mono>{c.credentialRef}</Mono> : 'None'}</dd>
                          <dt>Private network</dt>
                          <dd>{c.allowPrivateNetwork ? 'Allowed by an owner' : 'Not allowed'}</dd>
                          <dt>Reached as</dt>
                          <dd>{c.accountLogin ?? 'Not verified'}</dd>
                          <dt>Last checked</dt>
                          <dd>
                            {c.lastVerifiedAt ? (
                              <span className="tabular-nums">{when(c.lastVerifiedAt)}</span>
                            ) : (
                              'Never'
                            )}
                          </dd>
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
                                        (x) =>
                                          `${x.name} (${x.readOnly ? 'read-only' : 'needs approval'})`,
                                      )
                                      .join('; ')
                                  : 'None discovered yet'}
                              </dd>
                            </>
                          )}
                        </dl>
                        {(live || canExport) && (
                          <div
                            role="group"
                            aria-label={`Actions for ${c.displayName}`}
                            className="mt-3 flex flex-wrap items-start gap-2"
                          >
                            {live && (
                              <ActionForm
                                id={`verify-${c.id}`}
                                action={verifyConnectionAction.bind(
                                  null,
                                  tenantId,
                                  companyId,
                                  c.id,
                                )}
                                submit="Verify connection"
                                pending="Checking…"
                                fields={[]}
                              />
                            )}
                            {live && c.provider === 'mcp' && c.tools.length > 0 && (
                              <FormOverlay
                                trigger={
                                  <>
                                    Read-only tools
                                    <span className="sr-only"> of {c.displayName}</span>
                                  </>
                                }
                                size="sm"
                                title={`Read-only tools of ${c.displayName}`}
                              >
                                <ActionForm
                                  id={`tools-${c.id}`}
                                  action={setToolPolicyAction.bind(
                                    null,
                                    tenantId,
                                    companyId,
                                    c.id,
                                    c.version,
                                  )}
                                  submit="Save read-only tools"
                                  pending="Saving…"
                                  fields={[
                                    {
                                      kind: 'checkboxes',
                                      name: 'readOnlyTools',
                                      label: 'Read-only tools (run without approval)',
                                      options: c.tools.map((x) => ({
                                        value: x.name,
                                        label: x.name,
                                      })),
                                      defaultValues: c.tools
                                        .filter((x) => x.readOnly)
                                        .map((x) => x.name),
                                    },
                                  ]}
                                />
                              </FormOverlay>
                            )}
                            {canExport && (
                              <FormOverlay
                                trigger={
                                  <>
                                    Request export
                                    <span className="sr-only"> from {c.displayName}</span>
                                  </>
                                }
                                size="sm"
                                title={`Request export from ${c.displayName}`}
                              >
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
                              </FormOverlay>
                            )}
                            {live && (
                              <ActionForm
                                id={`revoke-${c.id}`}
                                confirm={{
                                  title: 'Revoke this connection?',
                                  description:
                                    'Anything that uses it stops working at once. A revoked connection cannot be restored.',
                                  action: 'Revoke connection',
                                }}
                                destructive
                                action={revokeConnectionAction.bind(
                                  null,
                                  tenantId,
                                  companyId,
                                  c.id,
                                  c.version,
                                )}
                                submit="Revoke"
                                pending="Revoking…"
                                fields={[]}
                              />
                            )}
                          </div>
                        )}
                      </li>
                    ),
                  };
                })}
              />
            )}
          </Section>
        </div>
      )}

      {tab === 'subscriptions' && (
        <Section
          id="subs-h"
          title="Event subscriptions"
          action={manage && subs.items.length > 0 && newSubscription('New event subscription')}
        >
          <p className="m-0 border-b px-4 py-3 text-muted-foreground">
            Events of this company are sent as signed HTTPS POSTs (header{' '}
            <Mono>X-AICOS-Signature</Mono>: HMAC-SHA256 over the timestamp and body). Failed
            deliveries are retried up to 8 times, then dead-lettered. Owners and admins can retry a
            dead-lettered event from its delivery log once the receiver is fixed.
          </p>
          {subs.items.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Webhook aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No event subscriptions yet.</EmptyTitle>
              </EmptyHeader>
              {manage && <EmptyContent>{newSubscription('New event subscription')}</EmptyContent>}
            </Empty>
          ) : (
            <Paged
              label="event subscriptions"
              className="m-0 list-none divide-y p-0"
              rows={subs.items.map((s) => {
                const log = logs.get(s.id);
                return {
                  key: s.id,
                  text: s.name,
                  node: (
                    <li key={s.id} className="px-4 py-4">
                      <h3 className="m-0 mb-3 flex flex-wrap items-center gap-2 text-base font-semibold">
                        {s.name}
                        <StatusBadge status={s.status} />
                      </h3>
                      <dl className="kv">
                        <dt>Events</dt>
                        <dd>{s.eventTypes.join(', ')}</dd>
                        <dt>Target</dt>
                        <dd>
                          <Mono>{s.targetUrl}</Mono>
                        </dd>
                        <dt>Signing secret</dt>
                        <dd>
                          <Mono>{s.secretRef}</Mono>
                        </dd>
                        <dt>Deliveries</dt>
                        <dd>
                          {s.deliveries.delivered} delivered, {s.deliveries.failed} failed attempts,{' '}
                          {s.deliveries.deadLettered} dead-lettered
                        </dd>
                      </dl>
                      <details className="mt-3">
                        <summary className="cursor-pointer font-medium">
                          Delivery log for {s.name}
                        </summary>
                        <div className="mt-3">
                          {!log || !log.ok ? (
                            <p className="notice error">
                              {log && !log.ok
                                ? log.problem.detail
                                : 'The delivery log is unavailable.'}
                            </p>
                          ) : (
                            <DeliveryLog
                              tenantId={tenantId}
                              companyId={companyId}
                              subscriptionId={s.id}
                              name={s.name}
                              items={log.data.items}
                              canRetry={manage && s.status === 'active'}
                            />
                          )}
                        </div>
                      </details>
                      {manage && s.status === 'active' && (
                        <div
                          role="group"
                          aria-label={`Actions for ${s.name}`}
                          className="mt-3 flex flex-wrap items-start gap-2"
                        >
                          <ActionForm
                            id={`revoke-sub-${s.id}`}
                            confirm={{
                              title: 'Revoke this subscription?',
                              description:
                                'Events stop being delivered to it. A revoked subscription cannot be restored.',
                              action: 'Revoke subscription',
                            }}
                            destructive
                            action={revokeSubscriptionAction.bind(
                              null,
                              tenantId,
                              companyId,
                              s.id,
                              s.version,
                            )}
                            submit="Revoke subscription"
                            pending="Revoking…"
                            fields={[]}
                          />
                        </div>
                      )}
                    </li>
                  ),
                };
              })}
            />
          )}
        </Section>
      )}
    </>
  );
}
