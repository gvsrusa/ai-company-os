import Link from 'next/link';
import type { Metadata } from 'next';
import { FileJson } from 'lucide-react';
import {
  Company,
  McpConnectionOAuth,
  McpIntakeReview,
  McpIntakeSources,
  type McpIntakeConnection,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { buttonVariants } from '@/components/ui/button';
import { api, type ApiResult } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import {
  applyAction,
  previewDetectedAction,
  previewJsonAction,
  revokeOAuthAction,
  startOAuthAction,
  testTransportAction,
} from './actions';
import {
  authorizationLine,
  isLive,
  isUuid,
  oauthNotice,
  outcome,
  revocationLine,
  sourceLine,
  testLine,
  transportLabel,
} from './intake-model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Import MCP servers' };
export const dynamic = 'force-dynamic';

type Conn = McpIntakeConnection;

/**
 * Cowork 07c — review MCP intake and bind OAuth to one connection (ADR-0224, Panes ADR-0213).
 * Paste definitions (or read a fresh, opted-in installation's detected configuration), review
 * every entry with a specific reason, create only the confirmed connections, authorize each with
 * its own OAuth, test the real transport, then grant tools in the 07b editor.
 */
export default async function McpIntake({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ review?: string; connection?: string; oauth?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const base = `/t/${tenantId}/c/${companyId}`;
  const mcp = `${base}/integrations/mcp`;
  const [tenant, company] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, T).then(must),
  ]);
  const manage = canManageCompanies(tenant.role);
  const crumbs = (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={base}>{company.name}</Link> ›{' '}
      <Link href={`${base}/integrations`}>Integrations</Link> › <Link href={mcp}>MCP access</Link> ›{' '}
      <span aria-current="page">Import</span>
    </nav>
  );
  const lede =
    'Bring server definitions in from JSON or a detected CLI configuration. Nothing connects, and no employee gains a tool, until you review the manifest, authorize and test each connection, and approve each grant.';

  if (!manage) {
    return (
      <>
        {crumbs}
        <PageHead
          title="Import MCP servers"
          lede={lede}
          readOnly="Importing servers needs owner or admin authority."
        />
        <p className="notice" role="status">
          You can see which servers are connected and who holds which tools on{' '}
          <Link href={mcp}>MCP access</Link>.
        </p>
      </>
    );
  }

  const reviewId = isUuid(sp.review) ? sp.review : undefined;
  const [sources, review] = await Promise.all([
    api(McpIntakeSources, `/v1/companies/${c}/mcp-intake/sources`, T),
    reviewId
      ? api(McpIntakeReview, `/v1/companies/${c}/mcp-intake/${encodeURIComponent(reviewId)}`, T)
      : Promise.resolve(null),
  ]);
  const r = review?.ok ? review.data : null;
  const conns = r?.connections ?? [];
  const oauthStates = new Map<string, ApiResult<McpConnectionOAuth>>(
    await Promise.all(
      conns.map(
        async (x) =>
          [
            x.connectionId,
            await api(
              McpConnectionOAuth,
              `/v1/connections/${encodeURIComponent(x.connectionId)}/oauth`,
              T,
            ),
          ] as const,
      ),
    ),
  );
  const notice = oauthNotice(sp.oauth);
  const importable = r?.candidates.filter((x) => x.disposition === 'importable') ?? [];
  const live = r ? isLive(r.expiresAt) : false;

  return (
    <>
      {crumbs}
      <PageHead
        title="Import MCP servers"
        lede={lede}
        actions={
          <Link href={mcp} className={buttonVariants({ variant: 'ghost' })}>
            MCP access
          </Link>
        }
      />
      {notice && (
        <p className={`notice ${notice.tone === 'error' ? 'error' : ''}`} role="status">
          {notice.text}
        </p>
      )}

      <Section id="source" title="1 · Source">
        <div className="grid gap-6">
          <div className="grid gap-2">
            <h3 className="m-0 text-sm font-medium">Paste JSON</h3>
            <p className="m-0 text-[13px] text-muted-foreground">
              An <Mono>mcpServers</Mono> object, as CLI agents write it. Only known fields are read.
              Commands are never run and inline keys or tokens are refused; refer to a stored
              credential or authorize with OAuth instead. Previewing contacts no server.
            </p>
            <ActionForm
              id="mcp-intake-json"
              action={previewJsonAction.bind(null, tenantId, companyId)}
              fields={[
                {
                  kind: 'textarea',
                  name: 'document',
                  label: 'Server definitions',
                  help: 'Up to 50 definitions and 64 KB. Example: {"mcpServers": {"docs": {"type": "http", "url": "https://…/mcp"}}}',
                  required: true,
                  maxLength: 65_536,
                  code: true,
                },
              ]}
              submit="Preview manifest"
              pending="Reading definitions…"
              cancelLabel={false}
            />
          </div>
          <div className="grid gap-2">
            <h3 className="m-0 text-sm font-medium">Detected CLI configuration</h3>
            <p className="m-0 text-[13px] text-muted-foreground">
              Read only from an enrolled private worker installation that an owner or admin opted
              in, and only while its latest report is fresh. Detection runs nothing and grants no
              CLI execution.
            </p>
            {!sources.ok ? (
              <p className="notice error" role="alert">
                Installations could not be read: {sources.problem.detail}
              </p>
            ) : sources.data.items.length === 0 ? (
              <p className="m-0 text-[13px]">
                No private worker installation is enrolled in {company.name}.
              </p>
            ) : (
              <ul className="grid">
                {sources.data.items.map((s) => (
                  <li
                    key={s.installationId}
                    className="flex flex-wrap items-center justify-between gap-2 border-b py-2 last:border-b-0"
                  >
                    <span className="grid gap-0.5">
                      <span className="text-sm">
                        {s.poolName} · <Mono>{s.installationId.slice(0, 8)}</Mono>
                      </span>
                      <span className="text-[13px] text-muted-foreground">{sourceLine(s)}</span>
                    </span>
                    {s.state === 'fresh' ? (
                      <ActionForm
                        id={`mcp-intake-detected-${s.installationId}`}
                        action={previewDetectedAction.bind(null, tenantId, companyId)}
                        fields={[
                          { kind: 'hidden', name: 'poolId', value: s.poolId },
                          { kind: 'hidden', name: 'installationId', value: s.installationId },
                        ]}
                        submit="Preview detected configuration"
                        pending="Reading the report…"
                        cancelLabel={false}
                        secondary
                        compact
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Section>

      <Section
        id="manifest"
        title="2 · Manifest preview"
        {...(r ? { count: r.candidates.length } : {})}
      >
        {review && !review.ok ? (
          <p className="notice error" role="alert">
            {review.status === 404
              ? 'That review is not in this company, or it is no longer visible to you.'
              : `The review could not be read: ${review.problem.detail}`}{' '}
            <Link href={`${mcp}/intake`}>Start a new import</Link>
          </p>
        ) : !r ? (
          <div className="grid gap-2 py-2">
            <FileJson aria-hidden="true" className="size-4 text-muted-foreground" />
            <p className="m-0">
              Paste definitions or choose a detected configuration to see which servers would import
              and why any are skipped.
            </p>
          </div>
        ) : (
          <div className="grid gap-4">
            <p className="m-0 text-[13px] text-muted-foreground">
              {r.counts.importable} of {r.candidates.length} importable ·{' '}
              {r.source.kind === 'installation' ? 'detected configuration' : 'pasted JSON'} ·
              reviewed {when(r.createdAt)} · digest <Mono>{shortDigest(r.digest)}</Mono>
            </p>
            <div
              role="region"
              aria-label="Manifest preview"
              tabIndex={0}
              className="overflow-x-auto"
            >
              <table className="w-full text-sm">
                <caption className="sr-only">
                  Every definition in the manifest with its transport and whether it imports, and
                  why not.
                </caption>
                <thead>
                  <tr className="border-b text-left">
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Server
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Transport
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Outcome
                    </th>
                    <th scope="col" className="py-2 pr-4 font-medium">
                      Reason
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {r.candidates.map((x) => {
                    const o = outcome(x);
                    return (
                      <tr key={x.key} className="border-b align-top">
                        <th scope="row" className="py-2 pr-4 text-left font-normal">
                          <span className="font-medium break-words">{x.name}</span>
                          {x.alias && (
                            <span className="block font-mono text-[12.5px] text-muted-foreground">
                              mcp:{x.alias}
                            </span>
                          )}
                          {x.endpoint && (
                            <span className="block font-mono text-[12.5px] break-all text-muted-foreground">
                              {x.endpoint}
                            </span>
                          )}
                        </th>
                        <td className="py-2 pr-4">{transportLabel(x.transport)}</td>
                        <td className="py-2 pr-4">
                          <StatusBadge status={o.status} text={o.text} />
                        </td>
                        <td className="py-2 pr-4 text-[13px]">{o.reason}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            {r.receipt ? (
              <p className="notice" role="status">
                Applied {when(r.receipt.appliedAt)}: created {r.receipt.created.length} connection
                {r.receipt.created.length === 1 ? '' : 's'}
                {r.receipt.notConfirmed.length > 0
                  ? `; ${r.receipt.notConfirmed.length} importable server(s) were left out`
                  : ''}
                . A review is applied once; <Link href={`${mcp}/intake`}>start a new import</Link>{' '}
                to add more.
              </p>
            ) : !live ? (
              <p className="notice error" role="status">
                This review expired before it was applied. Nothing was created.{' '}
                <Link href={`${mcp}/intake`}>Preview the definitions again</Link>.
              </p>
            ) : importable.length === 0 ? (
              <p className="notice" role="status">
                Nothing in this manifest can be imported. Fix the skipped definitions and preview
                again.
              </p>
            ) : (
              <ActionForm
                id="mcp-intake-apply"
                action={applyAction.bind(null, tenantId, companyId, r.id)}
                fields={[
                  { kind: 'hidden', name: 'digest', value: r.digest },
                  {
                    kind: 'checkboxes',
                    name: 'keys',
                    label: 'Create these connections',
                    options: importable.map((x) => ({
                      value: x.key,
                      label: `${x.name} (mcp:${x.alias}) at ${x.endpoint}${x.requiresPrivateNetwork ? ', private network' : ''}`,
                    })),
                    defaultValues: importable.map((x) => x.key),
                  },
                ]}
                submit="Create connections"
                pending="Creating…"
                cancelLabel={false}
              >
                <p className="m-0 text-[13px] text-muted-foreground">
                  Each becomes a connection you authorize and test separately. Importing grants no
                  employee any tool.
                </p>
              </ActionForm>
            )}
          </div>
        )}
      </Section>

      {conns.length > 0 && (
        <Section id="connect" title="3 · Connect and test" count={conns.length}>
          <ul className="grid">
            {conns.map((x) => (
              <ConnectionRow
                key={x.connectionId}
                conn={x}
                name={r?.candidates.find((k) => k.key === x.key)?.name ?? x.alias ?? x.key}
                oauth={oauthStates.get(x.connectionId) ?? null}
                focused={sp.connection === x.connectionId}
                tenantId={tenantId}
                companyId={companyId}
                reviewId={r?.id ?? null}
                mcp={mcp}
              />
            ))}
          </ul>
        </Section>
      )}
    </>
  );
}

function ConnectionRow({
  conn,
  name,
  oauth,
  focused,
  tenantId,
  companyId,
  reviewId,
  mcp,
}: {
  conn: Conn;
  name: string;
  oauth: ApiResult<McpConnectionOAuth> | null;
  focused: boolean;
  tenantId: string;
  companyId: string;
  reviewId: string | null;
  mcp: string;
}) {
  const o = oauth?.ok ? oauth.data : null;
  const auth = authorizationLine(o);
  const revoked = revocationLine(o);
  const id = conn.connectionId;
  const unusable = conn.status === 'revoked';
  return (
    <li
      id={`conn-${id}`}
      tabIndex={-1}
      className={`grid gap-3 border-b py-3 last:border-b-0 ${focused ? 'bg-[var(--select)]' : ''}`}
    >
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-medium break-words">{name}</span>
        <span className="font-mono text-[13px] text-muted-foreground">mcp:{conn.alias}</span>
        <StatusBadge status={conn.status} />
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted-foreground">Authorization</dt>
        <dd className="grid gap-0.5">
          <span>
            <StatusBadge status={auth.status} text={auth.text} />{' '}
            {o?.grant ? (
              <span className="text-muted-foreground">
                by <Mono>{o.grant.issuer}</Mono>, stored as <Mono>{o.grant.credentialRef}</Mono>
                {o.grant.accessExpiresAt ? `, expires ${when(o.grant.accessExpiresAt)}` : ''}
              </span>
            ) : (
              <span className="text-muted-foreground">
                OAuth for this connection only; other connections keep theirs.
              </span>
            )}
          </span>
          {revoked && <span>{revoked}</span>}
          {oauth && !oauth.ok && <span className="text-destructive">{oauth.problem.detail}</span>}
        </dd>
        <dt className="text-muted-foreground">Transport test</dt>
        <dd>
          {testLine(conn.transportTest, when)}
          {conn.transportTest.tools.length > 0 && (
            <span className="block font-mono text-[12.5px] break-words text-muted-foreground">
              {conn.transportTest.tools.join(', ')}
            </span>
          )}
        </dd>
      </dl>
      {!unusable && (
        <div className="flex flex-wrap items-start gap-4">
          {o?.status !== 'authorized' && (
            <ActionForm
              id={`mcp-oauth-${id}`}
              action={startOAuthAction.bind(null, tenantId, companyId, id, reviewId)}
              fields={[
                {
                  kind: 'text',
                  name: 'clientId',
                  label: 'OAuth client ID',
                  help: 'The client registered for this deployment with the server’s authorization server.',
                  required: true,
                  maxLength: 200,
                },
                {
                  kind: 'text',
                  name: 'scope',
                  label: 'Scope (optional)',
                  maxLength: 500,
                },
              ]}
              submit="Authorize…"
              pending="Contacting the authorization server…"
              cancelLabel={false}
              secondary
              compact
            />
          )}
          <ActionForm
            id={`mcp-test-${id}`}
            action={testTransportAction.bind(null, tenantId, companyId, id)}
            fields={[]}
            submit={conn.transportTest.outcome === 'not_run' ? 'Test transport' : 'Test again'}
            pending="Connecting and listing tools…"
            cancelLabel={false}
            secondary
            compact
          />
          {o?.status === 'authorized' && (
            <ActionForm
              id={`mcp-revoke-${id}`}
              action={revokeOAuthAction.bind(null, tenantId, companyId, id)}
              fields={[]}
              submit="Revoke authorization"
              pending="Revoking…"
              cancelLabel={false}
              destructive
              compact
              confirm={{
                title: `Revoke ${name}’s authorization?`,
                description:
                  'The connection stops working immediately: the next run or approval that uses it is refused. The provider is then asked to revoke the token.',
                action: 'Revoke',
              }}
            />
          )}
          {o?.lastRevocation?.providerDisposition === 'failed' && o.status !== 'authorized' && (
            <ActionForm
              id={`mcp-revoke-retry-${id}`}
              action={revokeOAuthAction.bind(null, tenantId, companyId, id)}
              fields={[]}
              submit="Retry provider cleanup"
              pending="Retrying…"
              cancelLabel={false}
              secondary
              compact
            />
          )}
        </div>
      )}
      {conn.transportTest.outcome === 'succeeded' && (
        <p className="m-0 text-[13px]">
          Next: choose which employees may call which of these tools.{' '}
          <Link href={`${mcp}?server=${id}#matrix`}>Review grants on MCP access</Link>
        </p>
      )}
    </li>
  );
}
