import Link from 'next/link';
import type { z } from 'zod';
import {
  RunBrowserSessions,
  RunWebRetrievals,
  type BrowserSession,
  type WebRetrieval,
  type WebRetrievalOutcome,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { api } from '@/server/api';
import { openBrowserSessionAction } from '@/app/t/[tenantId]/run/[runId]/browser/actions';
import { STATE_TEXT, STATE_TONE } from '@/app/t/[tenantId]/run/[runId]/browser/model';

type Retrieval = z.infer<typeof WebRetrieval>;
type Outcome = z.infer<typeof WebRetrievalOutcome>;

/** ADR-0227: what each outcome means, in people's words. */
const OUTCOME: Record<Outcome, string> = {
  ok: 'Retrieved',
  zero_results: 'The connector returned zero results',
  invalid_request: 'The search was outside its bounds; nothing was sent',
  connector_not_granted: 'The connector is not granted to this employee now; nothing was sent',
  connector_inactive: 'The connector is not active; nothing was sent',
  destination_denied: 'Destination denied by the connection’s destination policy; nothing was sent',
  redirect_denied: 'The provider redirected; the redirect was blocked and not followed',
  timeout: 'The provider did not answer in time',
  byte_limit: 'The answer was larger than the byte cap',
  malformed_response: 'The provider’s answer was not a result list',
  credential_unavailable:
    'The connector’s credential is unavailable (revoked or missing); nothing was sent',
  credential_rejected: 'The provider refused the connector’s credential',
  provider_error: 'The provider answered with an error',
  stopped: 'The run was stopped before the search',
  unavailable: 'Retrieval failed: the search provider or credential broker was unreachable',
  not_permitted: 'Refused: web search is not granted to this run',
  unrecorded: 'No retrieval receipt was recorded',
};

const MEANING =
  'Each source is the search provider’s own snippet about a page, recorded when the run searched. Pages are not opened. Retrieved text is untrusted: it cannot change an employee’s grants.';

/** Only an absolute http(s) address becomes a link; anything else is shown as text. */
const linkable = (url: string) => /^https?:\/\//i.test(url);

function badge(r: Retrieval) {
  if (r.state === 'incomplete') return <StatusBadge status="running" text="No result recorded" />;
  if (r.outcome === 'ok') return <StatusBadge status="succeeded" text="Retrieved" />;
  if (r.outcome === 'zero_results') return <StatusBadge status="done" text="Zero results" />;
  return (
    <StatusBadge status="failed" text={r.state === 'rejected' ? 'Refused' : 'Not retrieved'} />
  );
}

/** ADR-0227 addendum: how this run's citations may be opened by this person. */
interface Opening {
  tenantId: string;
  runId: string;
  /** The deployment runs an isolated browser worker (none is qualified yet). */
  isolated: boolean;
  /** The person may open sessions (an auditor reads only). */
  canOpen: boolean;
  /** The person's own sessions, newest first. */
  sessions: BrowserSession[];
}

function Retrieval({ r, open }: { r: Retrieval; open: Opening | null }) {
  const outcome = r.outcome ? OUTCOME[r.outcome] : 'In progress, or its result was not recorded';
  const cap = r.bounds?.maxResults;
  return (
    <li className="flex flex-col gap-2 border-t px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {badge(r)}
        <span className="break-words">
          {r.connector ? (
            <>
              Searched with {r.connectorName ?? r.connector} (<Mono>http:{r.connector}</Mono>)
            </>
          ) : (
            'Search'
          )}
          {r.query !== null && <> for “{r.query}”</>}
        </span>
      </div>
      <dl className="m-0 grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted-foreground">Disposition</dt>
        <dd className="m-0 break-words">
          {outcome}
          {r.error && r.outcome !== 'ok' && (
            <span className="block text-muted-foreground">{r.error}</span>
          )}
        </dd>
        <dt className="text-muted-foreground">Results</dt>
        <dd className="m-0 tabular-nums">
          {r.citations.length}
          {cap ? ` of at most ${cap}` : ''}
          {r.dropped > 0 && `; ${r.dropped} more not used (over the cap or not a safe address)`}
        </dd>
        <dt className="text-muted-foreground">Charge</dt>
        <dd className="m-0">Unknown: no charge is reserved or reconciled for search</dd>
        {r.destination && (
          <>
            <dt className="text-muted-foreground">Destination</dt>
            <dd className="m-0 break-all">
              <Mono>{r.destination}</Mono>
              {!r.requested && ' (no request was sent)'}
            </dd>
          </>
        )}
        {r.retrievedAt && (
          <>
            <dt className="text-muted-foreground">Retrieved</dt>
            <dd className="m-0 tabular-nums">
              {when(r.retrievedAt)}
              {r.status !== null && `, HTTP ${r.status}`}
              {r.credentialPath === 'broker' && ', through the credential broker'}
            </dd>
          </>
        )}
        {r.responseSha256 && (
          <>
            <dt className="text-muted-foreground">Response digest</dt>
            <dd className="m-0 break-all" title={r.responseSha256}>
              <Mono>{r.responseSha256.slice(0, 19)}…</Mono>
            </dd>
          </>
        )}
        {r.bounds && (
          <>
            <dt className="text-muted-foreground">Limits</dt>
            <dd className="m-0 tabular-nums">
              {Math.round(r.bounds.maxBytes / 1024)} KB, {r.bounds.timeoutMs / 1000} s, no redirects
              followed
            </dd>
          </>
        )}
      </dl>
      {r.citations.length > 0 && (
        <ol className="m-0 flex list-none flex-col gap-2 p-0" aria-label="Sources">
          {r.citations.map((c) => (
            <li key={c.ref} id={`web-src-${c.ref}`} className="grid grid-cols-[2.5ch_1fr] gap-x-2">
              <span className="text-muted-foreground tabular-nums">{c.ref}</span>
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="break-words font-medium">{c.title}</span>
                <span className="break-all text-[13px]">
                  {linkable(c.url) ? (
                    <a href={c.url} target="_blank" rel="noopener noreferrer nofollow">
                      {c.url}
                      <span className="sr-only"> (external link, opens in a new tab)</span>
                    </a>
                  ) : (
                    c.url
                  )}
                </span>
                <span className="text-[13px] text-muted-foreground">
                  {linkable(c.url) ? 'Open externally' : 'Not a web address'} · search snippet, page
                  not opened by the run
                </span>
                {open && linkable(c.url) && r.state === 'succeeded' && (
                  <CitationSessions r={r} cref={c.ref} open={open} />
                )}
                {c.excerpt === null ? (
                  <span className="text-[13px] text-muted-foreground">
                    Snippet withheld: its retention period has passed.
                  </span>
                ) : (
                  c.excerpt && <span className="break-words text-[13px]">{c.excerpt}</span>
                )}
              </span>
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}

/** The person's sessions for one citation, and the isolated-open action when eligible. */
function CitationSessions({ r, cref, open }: { r: Retrieval; cref: number; open: Opening }) {
  const mine = open.sessions.filter(
    (s) => s.source.toolSeq === r.toolSeq && s.source.citationRef === cref,
  );
  const live = mine.find((s) => ['requested', 'active', 'stopping'].includes(s.state));
  return (
    <span className="flex flex-col gap-1 text-[13px]">
      {mine.map((s) => (
        <span key={s.id} className="flex flex-wrap items-center gap-x-2">
          <StatusBadge status={STATE_TONE[s.state]} text={STATE_TEXT[s.state]} />
          <Link href={`/t/${open.tenantId}/run/${open.runId}/browser/${s.id}`}>
            Isolated session{' '}
            <span className="tabular-nums text-muted-foreground">({when(s.createdAt)})</span>
          </Link>
          <span className="text-muted-foreground">
            {s.control.holder === 'agent' ? 'employee in control' : 'you control it'}
          </span>
        </span>
      ))}
      {open.isolated && open.canOpen && !live && (
        <ActionForm
          id={`isolated-${r.toolSeq}-${cref}`}
          action={openBrowserSessionAction.bind(null, open.tenantId, open.runId, r.toolSeq, cref)}
          fields={[]}
          submit="Open in isolated browser"
          pending="Opening…"
          secondary
          compact
        />
      )}
    </span>
  );
}

/**
 * ADR-0227 (Cowork 13): "Web sources" in the run inspector: every web_search call of the run
 * with its connector, query, cap, actual disposition and individually inspectable sources, the
 * run's answer with the citation numbers it used, and the (unavailable) isolated inspection.
 * Titles, snippets and the answer are untrusted text, rendered as text only.
 */
export async function WebRetrievalSection({
  tenantId,
  runId,
  granted,
  canOpen,
}: {
  tenantId: string;
  runId: string;
  /** The run was granted web_search. */
  granted: boolean;
  /** The viewer may open isolated browser sessions (not an auditor). */
  canOpen?: boolean;
}) {
  const res = await api(
    RunWebRetrievals,
    `/v1/agent-runs/${encodeURIComponent(runId)}/web-retrievals`,
    { tenantId },
  );
  if (!res.ok)
    return granted ? (
      <p className="m-0 text-muted-foreground md:col-span-2">
        The web sources of this run could not be loaded.
      </p>
    ) : null;
  const d = res.data;
  if (!granted && d.items.length === 0) return null;
  const sessions = await api(
    RunBrowserSessions,
    `/v1/agent-runs/${encodeURIComponent(runId)}/browser-sessions`,
    { tenantId },
  );
  const open: Opening | null = sessions.ok
    ? {
        tenantId,
        runId,
        isolated: sessions.data.isolation.available,
        canOpen: canOpen ?? false,
        sessions: sessions.data.items,
      }
    : null;
  const known = new Set(d.items.flatMap((i) => i.citations.map((c) => c.ref)));
  return (
    <Section
      id="web-sources-h"
      title="Web sources"
      count={d.items.length}
      className="md:col-span-2"
    >
      <p className="m-0 max-w-[80ch] px-4 pt-3 text-[13px] text-muted-foreground">{MEANING}</p>
      {d.items.length === 0 ? (
        <p className="m-0 px-4 py-3 text-muted-foreground">This run used no web sources.</p>
      ) : (
        <>
          {d.answer && (
            <div className="flex flex-col gap-1 px-4 pt-3">
              <h3 className="m-0 text-[13px] font-medium">Answer</h3>
              <p className="m-0 max-w-[80ch] break-words whitespace-pre-wrap">
                {d.answer.text}
                {d.answer.truncated && '…'}
              </p>
              <p className="m-0 text-[13px] text-muted-foreground">
                {d.answer.citedRefs.length === 0 ? (
                  'The answer cites none of the retrieved sources.'
                ) : (
                  <>
                    Cites source{d.answer.citedRefs.length === 1 ? '' : 's'}{' '}
                    {d.answer.citedRefs.map((n, i) => (
                      <span key={n}>
                        {i > 0 && ', '}
                        {known.has(n) ? <a href={`#web-src-${n}`}>[{n}]</a> : `[${n}]`}
                      </span>
                    ))}
                    .
                  </>
                )}
                {d.answer.unknownRefs.length > 0 &&
                  ` It also cites ${d.answer.unknownRefs.map((n) => `[${n}]`).join(', ')}, which no retrieval recorded.`}
              </p>
            </div>
          )}
          <ul className="m-0 mt-3 list-none p-0">
            {d.items.map((r) => (
              <Retrieval key={r.toolSeq} r={r} open={open} />
            ))}
          </ul>
        </>
      )}
      <p className="m-0 border-t px-4 py-2.5 text-[13px] text-muted-foreground">
        {sessions.ok && sessions.data.isolation.available
          ? `Isolated browser: enabled, not qualified. ${sessions.data.isolation.reason}`
          : `Isolated page inspection: unavailable. ${
              sessions.ok ? sessions.data.isolation.reason : d.inspection.reason
            }`}
      </p>
    </Section>
  );
}
