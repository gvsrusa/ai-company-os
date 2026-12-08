import Link from 'next/link';
import type { Metadata } from 'next';
import {
  AgentList,
  Company,
  ConnectionList,
  EmployeeMcpGrantView,
  ExecutionPolicy,
} from '@aicos/contracts';
import { Plug } from 'lucide-react';
import { when } from '@/components/chrome';
import { Section, StatusBadge } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { McpGrantField } from '@/components/mcp-grant-field';
import { Button, buttonVariants } from '@/components/ui/button';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import { saveMcpGrantAction } from './actions';
import { cellText, discovery, matrixCell, serverColumns, type Discovery } from './mcp-matrix';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'MCP access' };
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const DISCOVERY: Record<Discovery, { status: string; text: string }> = {
  never_verified: { status: 'pending', text: 'Never verified' },
  pending: { status: 'pending', text: 'Discovering tools' },
  discovered: { status: 'active', text: 'Tools discovered' },
  failed: { status: 'failed', text: 'Discovery failed' },
  revoked: { status: 'revoked', text: 'Revoked' },
};

/**
 * Cowork 07b: which tools each AI employee may call on each MCP server, and what a run would
 * actually get. The matrix is composed from the company's employees, connections and execution
 * policy; one explicit employee/server pair opens the authoritative grant read and its editor.
 */
export default async function McpAccess({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ agent?: string; server?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, agents, conns, policy] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(AgentList, `/v1/companies/${c}/agents`, t).then(must),
    api(ConnectionList, `/v1/companies/${c}/connections`, t).then(must),
    api(ExecutionPolicy, `/v1/companies/${c}/execution-policy`, t).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const people = agents.items.filter((a) => a.status !== 'retired');
  const servers = serverColumns(conns.items, people);
  const here = `/t/${tenantId}/c/${companyId}/integrations/mcp`;
  const integrations = `/t/${tenantId}/c/${companyId}/integrations`;
  const pairHref = (agent: string, server: string) =>
    `${here}?agent=${agent}&server=${server}#grant`;

  // The pair is opened only when both ids belong to the lists this person can see.
  const agentId = sp.agent && UUID.test(sp.agent) ? sp.agent : undefined;
  const serverId = sp.server && UUID.test(sp.server) ? sp.server : undefined;
  const pickedAgent = people.find((a) => a.id === agentId);
  const pickedServer = servers.find((s) => s.id === serverId);
  const grant =
    pickedAgent && pickedServer
      ? await api(
          EmployeeMcpGrantView,
          `/v1/agents/${encodeURIComponent(pickedAgent.id)}/mcp-grants/${encodeURIComponent(pickedServer.id)}`,
          t,
        )
      : null;

  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="MCP access"
        lede={`Which tools each AI employee may call, per server. A grant only takes effect within ${company.name}'s connections and the execution policy; the effective count shows what a run would actually get.`}
        readOnly={
          manage
            ? undefined
            : 'Read-only: you can see who has which tools. Connecting servers and changing grants need admin authority.'
        }
      />

      <Section
        id="servers"
        title="Company MCP servers"
        count={servers.length}
        action={
          manage ? (
            <span className="flex flex-wrap gap-2">
              <Link
                href={`/t/${tenantId}/c/${companyId}/integrations/mcp/intake`}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                Import MCP servers
              </Link>
              <Link
                href={integrations}
                className={buttonVariants({ variant: 'outline', size: 'sm' })}
              >
                Connect an MCP server
              </Link>
            </span>
          ) : undefined
        }
      >
        {servers.length === 0 ? (
          <div className="grid gap-2 py-2">
            <Plug aria-hidden="true" className="size-4 text-muted-foreground" />
            <p>No MCP server is connected to {company.name}.</p>
            {manage ? (
              <p className="text-muted-foreground text-sm">
                Connect one on the <Link href={integrations}>Integrations page</Link>; its tools
                appear here as a column once discovery finishes.
              </p>
            ) : null}
          </div>
        ) : (
          <ul className="grid">
            {servers.map((s) => {
              const d = DISCOVERY[discovery(s)];
              return (
                <li key={s.id} className="grid gap-0.5 border-b py-2 last:border-b-0">
                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span className="font-medium break-words">{s.displayName}</span>
                    <span className="font-mono text-[13px] text-muted-foreground">
                      mcp:{s.alias}
                    </span>
                    <StatusBadge status={d.status} text={d.text} />
                  </div>
                  <p className="text-muted-foreground text-[13px]">
                    {s.tools.length} tool(s)
                    {s.lastVerifiedAt
                      ? `, last observed ${when(s.lastVerifiedAt)}`
                      : ', never observed'}
                    {s.status === 'failed' && s.lastError ? `. Last error: ${s.lastError}` : ''}
                  </p>
                </li>
              );
            })}
          </ul>
        )}
      </Section>

      <Section id="matrix" title="Employees and tools" count={people.length}>
        {people.length === 0 ? (
          <p className="py-2">
            {company.name} has no AI employees yet.{' '}
            <Link href={`/t/${tenantId}/c/${companyId}/agents`}>Hire one on AI employees</Link>.
          </p>
        ) : servers.length === 0 ? (
          <p className="text-muted-foreground py-2">
            No server to grant. Connect an MCP server and its tools appear here as one column per
            server.
          </p>
        ) : (
          <>
            {/* Phones: pick an employee and a server first, then edit native checkboxes. */}
            <form method="get" action={`${here}#grant`} className="grid gap-3 py-2 sm:hidden">
              <div className="grid gap-1 text-sm">
                <label htmlFor="mcp-pick-agent" className="font-medium">
                  Employee
                </label>
                <select
                  id="mcp-pick-agent"
                  name="agent"
                  defaultValue={pickedAgent?.id}
                  className="h-11 rounded-md border bg-background px-2"
                >
                  {people.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}, {a.roleTitle}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid gap-1 text-sm">
                <label htmlFor="mcp-pick-server" className="font-medium">
                  Server
                </label>
                <select
                  id="mcp-pick-server"
                  name="server"
                  defaultValue={pickedServer?.id}
                  className="h-11 rounded-md border bg-background px-2"
                >
                  {servers.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.displayName} (mcp:{s.alias})
                    </option>
                  ))}
                </select>
              </div>
              <Button type="submit" variant="outline" size="lg" className="justify-self-start">
                Show tools
              </Button>
            </form>
            {/* Wider: a labelled matrix that scrolls inside its own region. */}
            <div
              role="region"
              aria-label="Grants by employee and MCP server"
              tabIndex={0}
              className="hidden overflow-x-auto sm:block"
            >
              <table className="w-full text-sm">
                <caption className="sr-only">
                  Granted and effective MCP tools for each employee and server. Open a cell to edit
                  that one grant.
                </caption>
                <thead>
                  <tr className="border-b text-left">
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Employee
                    </th>
                    {servers.map((s) => (
                      <th key={s.id} scope="col" className="py-2 pr-4 font-medium">
                        {s.displayName}
                        <span className="block font-mono text-[12px] font-normal text-muted-foreground">
                          {DISCOVERY[discovery(s)].text}
                        </span>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {people.map((a) => (
                    <tr key={a.id} className="border-b align-top">
                      <th scope="row" className="py-2 pr-4 text-left font-normal">
                        <span className="font-medium">{a.name}</span>
                        <span className="block text-[13px] text-muted-foreground">
                          {a.roleTitle}
                          {a.status === 'paused' ? ', paused' : ''}
                        </span>
                      </th>
                      {servers.map((s) => {
                        const cell = matrixCell(a, s, policy.allowedTools);
                        const open = a.id === pickedAgent?.id && s.id === pickedServer?.id;
                        return (
                          <td
                            key={s.id}
                            className={`py-2 pr-4 ${open ? 'bg-[var(--select)]' : ''}`}
                          >
                            <Link
                              href={pairHref(a.id, s.id)}
                              aria-current={open ? 'true' : undefined}
                              aria-label={`${a.name}, ${s.displayName}: ${cellText(cell)}. ${manage ? 'Review or edit' : 'Review'} this grant`}
                            >
                              {cellText(cell)}
                            </Link>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
      </Section>

      {pickedAgent && pickedServer && grant ? (
        <Section id="grant" title={`${pickedAgent.name} on ${pickedServer.displayName}`}>
          {grant.ok ? (
            <GrantDetail
              view={grant.data}
              action={saveMcpGrantAction.bind(
                null,
                tenantId,
                companyId,
                pickedAgent.id,
                pickedServer.id,
              )}
            />
          ) : (
            <p className="notice error" role="alert">
              {grant.status === 404 || grant.status === 403
                ? 'This grant is not available to you. The employee or server may have moved or been removed.'
                : `The grant could not be loaded: ${grant.problem.detail}`}
            </p>
          )}
        </Section>
      ) : agentId || serverId ? (
        <Section id="grant" title="Grant">
          <p className="notice">
            That employee or server is not in {company.name}. Choose a cell in the matrix.
          </p>
        </Section>
      ) : null}
    </>
  );
}

function GrantDetail({
  view,
  action,
}: {
  view: EmployeeMcpGrantView;
  action: Parameters<typeof McpGrantField>[0]['action'];
}) {
  const c = view.connection;
  const observed = c.lastVerifiedAt ? when(c.lastVerifiedAt) : null;
  return (
    <div className="grid gap-4">
      {c.discovery === 'failed' ? (
        <p className="notice error">
          <strong>Discovery failed.</strong> {c.lastError ?? 'The server did not answer.'} Existing
          grants and the last observed tool list are kept
          {observed ? ` (observed ${observed})` : ''}. Grants can be removed; adding waits for a
          successful verification.
        </p>
      ) : c.discovery === 'never_verified' ? (
        <p className="notice">
          <strong>Never verified.</strong> Verify the connection on the Integrations page to
          discover its tools.
        </p>
      ) : c.discovery === 'pending' ? (
        <p className="notice">
          <strong>Discovering tools.</strong> Grants can be added once discovery finishes.
        </p>
      ) : c.discovery === 'revoked' ? (
        <p className="notice error">
          <strong>Revoked.</strong> No run can use this server. Remaining grants can only be
          removed.
        </p>
      ) : null}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted-foreground">Tools observed</dt>
        <dd>{observed ?? 'Never'}</dd>
        <dt className="text-muted-foreground">Execution policy</dt>
        <dd>
          {view.policy.isDefault
            ? 'Company default (not saved yet)'
            : `Version ${view.policy.version}`}
        </dd>
        <dt className="text-muted-foreground">Employee version</dt>
        <dd>{view.version}</dd>
      </dl>
      <McpGrantField key={`${view.agent.id}:${c.id}`} view={view} action={action} />
    </div>
  );
}
