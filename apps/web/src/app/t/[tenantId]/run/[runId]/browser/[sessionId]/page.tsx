import Link from 'next/link';
import type { Metadata } from 'next';
import { AgentRun, BrowserSession } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { when } from '@/components/chrome';
import { api } from '@/server/api';
import {
  clearBrowserSessionAction,
  controlBrowserSessionAction,
  navigateBrowserSessionAction,
  stopBrowserSessionAction,
} from '../actions';
import { STATE_HELP, STATE_TEXT, STATE_TONE, controlText, receiptText } from '../model';

export const dynamic = 'force-dynamic';

export const metadata: Metadata = { title: 'Isolated browser session' };

const quiet = 'm-0 text-[13px] text-muted-foreground';
const enc = encodeURIComponent;

/**
 * ADR-0227 addendum (Cowork 13b): one person's isolated browser session for one search
 * citation. Shows the source receipt, the approved destination, the lifecycle state, who holds
 * control, the worker's sanitized navigation evidence and its stop/clear receipts. Every action
 * is fenced by the session version; page content is never shown or stored here.
 */
export default async function BrowserSessionPage({
  params,
}: {
  params: Promise<{ tenantId: string; runId: string; sessionId: string }>;
}) {
  const { tenantId, runId, sessionId } = await params;
  const [res, runRes] = await Promise.all([
    api(BrowserSession, `/v1/browser-sessions/${enc(sessionId)}`, { tenantId }),
    api(AgentRun, `/v1/agent-runs/${enc(runId)}`, { tenantId }),
  ]);
  const back = `/t/${tenantId}/run/${runId}#web-sources-h`;
  if (!res.ok || res.data.runId !== runId)
    return (
      <>
        <PageHead title="Isolated browser session" />
        <p className="m-0 text-muted-foreground" role="alert">
          {res.ok || res.status === 404
            ? 'This session does not exist, or it belongs to someone else. Sessions are visible only to the person who opened them.'
            : res.status === 403
              ? 'You do not have access to this session.'
              : 'This session could not be loaded. Reload to try again.'}
        </p>
        <p className="m-0">
          <Link href={back}>Back to the run’s web sources</Link>
        </p>
      </>
    );
  const s = res.data;
  const agentName = runRes.ok ? runRes.data.agentName : null;
  const v = s.version;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/run/${runId}`}>
          {runRes.ok ? `Run by ${runRes.data.agentName}` : 'Run'}
        </Link>{' '}
        › <Link href={back}>Web sources</Link> › <span>Source [{s.source.citationRef}]</span>
      </nav>
      <PageHead
        title={s.source.title || `Source [${s.source.citationRef}]`}
        meta={<StatusBadge status={STATE_TONE[s.state]} text={STATE_TEXT[s.state]} />}
        lede="An isolated browser session for one cited search result. It is read-only: uploads, form posts, downloads to this device and credential transfer are blocked, and only the approved destination below can be opened."
      />
      <div className="flex flex-col gap-6">
        {(STATE_HELP[s.state] || s.stateReason) && (
          <p className="m-0 max-w-[80ch]" role="status">
            {STATE_HELP[s.state]}
            {s.stateReason && <span className="block text-muted-foreground">{s.stateReason}</span>}
          </p>
        )}
        <Section id="browser-source-h" title="Source">
          <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 px-4 py-3 text-[13px]">
            <dt className="text-muted-foreground">Cited as</dt>
            <dd className="m-0 tabular-nums">
              [{s.source.citationRef}]{s.source.rank !== null && `, rank ${s.source.rank}`} · tool
              call {s.source.toolSeq}
            </dd>
            {s.source.query !== null && (
              <>
                <dt className="text-muted-foreground">Search</dt>
                <dd className="m-0 break-words">
                  “{s.source.query}”
                  {s.source.connector && (
                    <>
                      {' '}
                      with <Mono>http:{s.source.connector}</Mono>
                    </>
                  )}
                </dd>
              </>
            )}
            {s.source.retrievedAt && (
              <>
                <dt className="text-muted-foreground">Retrieved</dt>
                <dd className="m-0 tabular-nums">{when(s.source.retrievedAt)}</dd>
              </>
            )}
            <dt className="text-muted-foreground">Address</dt>
            <dd className="m-0 break-all">
              <Mono>
                {s.source.origin}
                {s.source.path}
              </Mono>{' '}
              <span className="text-muted-foreground">(query string not recorded)</span>
            </dd>
            <dt className="text-muted-foreground">Destination</dt>
            <dd className="m-0 break-all">
              {s.approvedOrigins.map((o, i) => (
                <span key={o}>
                  {i > 0 && ', '}
                  <Mono>{o}</Mono>
                </span>
              ))}{' '}
              <span className="text-muted-foreground">only, public addresses only</span>
            </dd>
            <dt className="text-muted-foreground">Browser</dt>
            <dd className="m-0 break-words">
              {s.runtime.identity
                ? `${s.runtime.identity}${s.runtime.qualified ? '' : ' (not qualified)'}`
                : 'No isolated worker has claimed this session'}
              {s.runtime.leaseExpiresAt && (
                <span className="block text-muted-foreground tabular-nums">
                  Lease until {when(s.runtime.leaseExpiresAt)}
                </span>
              )}
            </dd>
          </dl>
        </Section>
        <Section id="browser-control-h" title="Control">
          <div className="flex flex-col gap-3 px-4 py-3">
            <p className="m-0">
              {controlText(s, agentName)}
              {s.control.holder === 'agent' && s.control.expiresAt && (
                <span className="tabular-nums"> ({when(s.control.expiresAt)})</span>
              )}
            </p>
            <p className={quiet}>
              Text on a page is data: it cannot grant control, change the destination or start
              anything.
            </p>
            {s.viewer.canNavigate && (
              <ActionForm
                id={`navigate-${s.id}`}
                action={navigateBrowserSessionAction.bind(null, tenantId, runId, s.id, v)}
                fields={[
                  {
                    kind: 'text',
                    name: 'url',
                    label: 'Address',
                    help: `Within ${s.approvedOrigins.join(', ')}`,
                    required: true,
                    maxLength: 2000,
                    defaultValue: `${s.source.origin}${s.source.path}`,
                  },
                ]}
                submit="Navigate"
                pending="Sending…"
                compact
              />
            )}
            {s.viewer.canControl && s.control.holder === 'person' && (
              <ActionForm
                id={`grant-${s.id}`}
                action={controlBrowserSessionAction.bind(null, tenantId, runId, s.id, v, 'agent')}
                fields={[
                  {
                    kind: 'number',
                    name: 'minutes',
                    label: 'Minutes',
                    help: 'From 1 to 30. You can take control back at any time.',
                    min: 1,
                    max: 30,
                    defaultValue: 10,
                  },
                ]}
                submit={`Let ${agentName ?? 'the employee'} navigate`}
                pending="Granting…"
                secondary
                compact
              />
            )}
            {s.control.holder === 'agent' && (
              <ActionForm
                id={`revoke-${s.id}`}
                action={controlBrowserSessionAction.bind(null, tenantId, runId, s.id, v, 'person')}
                fields={[]}
                submit="Take control back"
                pending="Taking control…"
                compact
              />
            )}
          </div>
        </Section>
        <Section
          id="browser-navigation-h"
          title="Navigation"
          count={s.navigation.length + s.commands.length}
        >
          {s.navigation.length === 0 && s.commands.length === 0 ? (
            <p className="m-0 px-4 py-3 text-muted-foreground">
              Nothing has been opened in this session.
            </p>
          ) : (
            <ol className="m-0 flex list-none flex-col p-0" aria-label="Navigation evidence">
              {s.commands.map((c) => (
                <li key={`c${c.seq}`} className="border-t px-4 py-2 text-[13px]">
                  <span className="break-all">
                    <Mono>
                      {c.origin}
                      {c.path}
                    </Mono>
                  </span>{' '}
                  <span className="text-muted-foreground">
                    requested by {c.actor === 'person' ? 'you' : (agentName ?? 'the employee')} ·{' '}
                    {c.state === 'queued'
                      ? 'waiting for the worker'
                      : c.state === 'delivered'
                        ? 'taken by the worker'
                        : 'superseded (control or data changed first)'}{' '}
                    · <span className="tabular-nums">{when(c.at)}</span>
                  </span>
                </li>
              ))}
              {s.navigation.map((e) => (
                <li key={`e${e.seq}`} className="border-t px-4 py-2 text-[13px]">
                  <StatusBadge
                    status={e.disposition === 'allowed' ? 'done' : 'rejected'}
                    text={e.kind.replace(/_/g, ' ')}
                  />{' '}
                  {e.origin && (
                    <span className="break-all">
                      <Mono>
                        {e.origin}
                        {e.path}
                      </Mono>
                    </span>
                  )}{' '}
                  <span className="text-muted-foreground">
                    {e.reason && `${e.reason.replace(/_/g, ' ')} · `}
                    <span className="tabular-nums">{when(e.at)}</span>
                  </span>
                </li>
              ))}
            </ol>
          )}
          <p className={`${quiet} border-t px-4 py-2.5`}>
            Navigation evidence is reported by the isolated worker. It is kept apart from the search
            snippet the run recorded and never includes page text, cookies or query strings.
          </p>
        </Section>
        <Section id="browser-end-h" title="Stop and clear">
          <div className="flex flex-col gap-3 px-4 py-3">
            {s.receipts.length > 0 && (
              <ul className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
                {s.receipts.map((r) => (
                  <li key={`${r.kind}-${r.generation}`}>
                    {receiptText(r)}
                    <span className="text-muted-foreground tabular-nums">
                      {' '}
                      · requested {when(r.requestedAt)}
                      {r.confirmedAt && `, reported ${when(r.confirmedAt)}`}
                      {r.runtime && ` by ${r.runtime}`}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap gap-3">
              {s.viewer.canStop && (
                <ActionForm
                  id={`stop-${s.id}`}
                  action={stopBrowserSessionAction.bind(null, tenantId, runId, s.id, v)}
                  fields={[]}
                  submit="Stop"
                  pending="Stopping…"
                  secondary
                  compact
                />
              )}
              {s.viewer.canClear && (
                <ActionForm
                  id={`clear-${s.id}`}
                  action={clearBrowserSessionAction.bind(null, tenantId, runId, s.id, v)}
                  fields={[]}
                  submit="Clear data"
                  pending="Clearing…"
                  destructive
                  compact
                  confirm={{
                    title: 'Clear this session’s browser data?',
                    description:
                      'The isolated browser profile is destroyed, including any logins and local storage. Earlier navigation requests stop counting. This cannot be undone.',
                    action: 'Clear data',
                  }}
                />
              )}
            </div>
            {!s.viewer.canStop && !s.viewer.canClear && (
              <p className={quiet}>Nothing is left to stop or clear.</p>
            )}
          </div>
        </Section>
      </div>
    </>
  );
}
