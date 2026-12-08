import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import {
  Company,
  GROUP_NAME_MAX,
  PINS_MAX,
  ProjectPage,
  SEARCH_QUERY_MAX,
  SESSION_TITLE_MAX,
  SessionHistory,
  SessionSearchPage,
} from '@aicos/contracts';
import { ListPages, PageHead, Section, TabNav } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { when } from '@/components/chrome';
import { Button } from '@/components/ui/button';
import { api } from '@/server/api';
import { canCreateProjects, loadMe, loadTenant, must } from '@/server/data';
import { attempt } from '../work/read';
import { createSessionAction } from './actions';
import { createGroupAction } from './history-actions';
import { HistoryRow } from './history-list';
import { byDate, byProject, type Grouping } from './history-model';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Cowork sessions' };
export const dynamic = 'force-dynamic';

type Params = {
  view?: string;
  by?: string;
  cursor?: string;
  q?: string;
  in?: string;
  archived?: string;
  scursor?: string;
};

/**
 * Cowork 14 + 14b (ADR-0228 and addendum): every session the caller can see in this company (their
 * own and those shared with them), organized by project or date, with their pins, unread counts
 * and groups; search over message bodies; and a form to start a session. Everything is read again
 * on each request (no browser cache), so lost access removes titles, snippets and counts at once.
 * Search state lives in the URL, so Back returns to the same results.
 */
export default async function CoworkSessionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<Params>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const archived = sp.view === 'archived';
  const grouping: Grouping = sp.by === 'date' ? 'date' : 'project';
  const q = (sp.q ?? '').trim();
  const t = { tenantId };
  const c$ = `/v1/companies/${encodeURIComponent(companyId)}`;
  const listQuery = new URLSearchParams({ limit: '20', view: archived ? 'archived' : 'active' });
  if (sp.cursor) listQuery.set('cursor', sp.cursor);
  const searchQuery = new URLSearchParams({ q, limit: '20' });
  if (sp.in) searchQuery.set(sp.in.startsWith('s:') ? 'sessionId' : 'projectId', sp.in.slice(2));
  if (sp.archived === 'true') searchQuery.set('includeArchived', 'true');
  if (sp.scursor) searchQuery.set('cursor', sp.scursor);
  const [tenant, me, company, projects, history, hits] = await Promise.all([
    loadTenant(tenantId),
    loadMe(),
    api(Company, c$, t).then(must),
    api(ProjectPage, `${c$}/projects?limit=100`, t),
    attempt(
      () => api(SessionHistory, `${c$}/cowork-session-history?${listQuery}`, t),
      unstable_rethrow,
    ),
    q.length >= 2
      ? attempt(
          () => api(SessionSearchPage, `${c$}/cowork-session-search?${searchQuery}`, t),
          unstable_rethrow,
        )
      : Promise.resolve(null),
  ]);
  const cowork = `/t/${tenantId}/c/${companyId}/cowork`;
  const base = `${cowork}/sessions`;
  const open = projects.ok ? projects.data.items.filter((p) => p.status !== 'archived') : [];
  const keep: Record<string, string> = {};
  if (archived) keep.view = 'archived';
  if (grouping === 'date') keep.by = 'date';
  const here = (extra: Record<string, string>) => {
    const s = new URLSearchParams({ ...keep, ...extra }).toString();
    return `${base}${s ? `?${s}` : ''}`;
  };
  const searchKeep: Record<string, string> = { ...keep, q };
  if (sp.in) searchKeep.in = sp.in;
  if (sp.archived === 'true') searchKeep.archived = 'true';
  const resultsUrl = `${base}?${new URLSearchParams(searchKeep)}`;
  const data = history.kind === 'ok' ? history.data : null;
  const pinnedIds = data ? data.pinned.map((x) => x.session.id) : [];
  const all = data ? [...data.pinned, ...data.items] : [];
  const titleOf = new Map(all.map((x) => [x.session.id, x.session.title]));
  const groups = data
    ? grouping === 'date'
      ? byDate(data.items, new Date())
      : byProject(data.items)
    : [];
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}/c/${companyId}`}>{company.name}</Link> ›{' '}
        <Link href={cowork}>Cowork</Link> › <span aria-current="page">Sessions</span>
      </nav>
      <PageHead
        title="Sessions"
        lede="Your conversations about one project's work, kept in order so you can pick each up where you left it. A session is yours alone until you add someone to it; sending a message runs nothing."
      />
      <Section id="search" title="Search messages">
        {/* Keyed by person: an account switch never shows the previous person's query. */}
        <form
          key={me.id}
          method="get"
          action={base}
          role="search"
          aria-label="Search your sessions' messages"
          className="flex flex-wrap items-end gap-3"
        >
          {archived && <input type="hidden" name="view" value="archived" />}
          {grouping === 'date' && <input type="hidden" name="by" value="date" />}
          <div className="field min-w-56 flex-1">
            <label htmlFor="session-search-q">Words to find</label>
            <input
              id="session-search-q"
              name="q"
              type="search"
              defaultValue={q}
              minLength={2}
              maxLength={SEARCH_QUERY_MAX}
              aria-describedby="session-search-help"
            />
          </div>
          <div className="field min-w-44 sm:max-w-64">
            <label htmlFor="session-search-in">Where</label>
            <select id="session-search-in" name="in" defaultValue={sp.in ?? ''}>
              <option value="">All your sessions in {company.name}</option>
              {open.map((p) => (
                <option key={p.id} value={`p:${p.id}`}>
                  Sessions in {p.name}
                </option>
              ))}
              {sp.in?.startsWith('s:') && (
                <option value={sp.in}>
                  This session: {titleOf.get(sp.in.slice(2)) ?? 'the one you chose'}
                </option>
              )}
            </select>
          </div>
          <label className="flex items-center gap-2 pb-2">
            <input
              type="checkbox"
              name="archived"
              value="true"
              defaultChecked={sp.archived === 'true'}
            />
            Include archived
          </label>
          <Button type="submit" variant="outline" size="lg">
            Search
          </Button>
          <p id="session-search-help" className="m-0 w-full text-sm text-muted-foreground">
            Finds messages containing every word you type, exactly as written (up to five words).
            Only sessions you can open now are searched.
          </p>
        </form>
        {q.length > 0 && q.length < 2 && (
          <p className="notice m-0 mt-3" role="status">
            Type at least two characters to search.
          </p>
        )}
        {hits && (
          <div className="mt-4" aria-live="polite">
            {hits.kind === 'denied' ? (
              <p className="notice m-0" role="status">
                That scope is no longer available to you.{' '}
                <Link href={base}>Search all sessions</Link>.
              </p>
            ) : hits.kind === 'stale' ? (
              <p className="notice m-0" role="status">
                That page of results belongs to another search or sign-in.{' '}
                <Link href={here({ q })}>Show the first results</Link>.
              </p>
            ) : hits.kind === 'unavailable' ? (
              <p className="notice error m-0" role="alert">
                The search could not run. Nothing changed; try again.
              </p>
            ) : hits.data.items.length === 0 ? (
              <p className="m-0 text-muted-foreground" role="status">
                {sp.scursor ? 'No more matches.' : `No message matches “${q}”.`}
              </p>
            ) : (
              <>
                <p className="m-0 text-sm text-muted-foreground" role="status">
                  {hits.data.totalCapped ? 'More than ' : ''}
                  <span className="tabular-nums">{hits.data.total}</span>{' '}
                  {hits.data.total === 1 ? 'message matches' : 'messages match'}, newest first.
                </p>
                <ol className="m-0 grid list-none gap-0 p-0" aria-label="Matching messages">
                  {hits.data.items.map((x) => (
                    <li key={x.messageId} className="border-b py-2 last:border-b-0">
                      <Link
                        href={`${base}/${encodeURIComponent(x.sessionId)}?message=${encodeURIComponent(x.messageId)}&from=${encodeURIComponent(resultsUrl)}#m-${x.messageId}`}
                        className="grid gap-0.5 no-underline [overflow-wrap:anywhere]"
                      >
                        <span className="font-medium text-foreground">
                          {x.sessionTitle}{' '}
                          <span className="text-sm font-normal text-muted-foreground">
                            · message #{x.sequence}
                          </span>
                        </span>
                        <span className="text-sm text-foreground">
                          {x.snippet.truncatedStart && '…'}
                          {x.snippet.text}
                          {x.snippet.truncatedEnd && '…'}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {x.project.name}
                          {x.archived && ' · Archived'} ·{' '}
                          <time dateTime={x.createdAt}>{when(x.createdAt)}</time>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ol>
                <ListPages
                  label="Search result pages"
                  base={base}
                  cursor={sp.scursor}
                  nextCursor={hits.data.nextCursor}
                  anchor="search"
                  param="scursor"
                  keep={searchKeep}
                />
              </>
            )}
          </div>
        )}
      </Section>
      {canCreateProjects(tenant.role) ? (
        <Section id="new-session" title="Start a session">
          {!projects.ok ? (
            <p className="notice error m-0" role="alert">
              This company&rsquo;s projects could not be read, so no session can be started now.
              Reload to try again.
            </p>
          ) : open.length === 0 ? (
            <p className="notice m-0" role="status">
              No open project yet.{' '}
              <Link href={`/t/${tenantId}/c/${companyId}`}>Create a project</Link> first; a session
              belongs to one project.
            </p>
          ) : (
            <ActionForm
              id="new-session-form"
              action={createSessionAction.bind(null, tenantId, companyId)}
              idempotencyKey={randomUUID()}
              fields={[
                {
                  kind: 'select',
                  name: 'projectId',
                  label: 'Project',
                  options: open.map((p) => ({ value: p.id, label: p.name })),
                },
                {
                  kind: 'text',
                  name: 'title',
                  label: 'Title',
                  help: `What this conversation is about, up to ${SESSION_TITLE_MAX} characters.`,
                  required: true,
                  maxLength: SESSION_TITLE_MAX,
                },
              ]}
              submit="Start session"
              pending="Starting…"
            />
          )}
        </Section>
      ) : (
        <p className="notice m-0" role="status">
          Read-only: starting a session needs an owner, admin or member role.
        </p>
      )}
      <Section id="recent-sessions" title={archived ? 'Archived sessions' : 'Your sessions'}>
        <TabNav
          label="Which sessions"
          current={archived ? 'archived' : 'active'}
          tabs={[
            { key: 'active', text: 'Active' },
            { key: 'archived', text: 'Archived' },
          ]}
          href={(k) => {
            const s = new URLSearchParams(grouping === 'date' ? { by: 'date' } : {});
            if (k === 'archived') s.set('view', 'archived');
            const qs = s.toString();
            return `${base}${qs ? `?${qs}` : ''}#recent-sessions`;
          }}
        />
        <p className="m-0 mb-3 text-sm">
          Group by:{' '}
          {grouping === 'project' ? (
            <strong aria-current="true">project</strong>
          ) : (
            <Link href={`${base}${archived ? '?view=archived' : ''}#recent-sessions`}>project</Link>
          )}{' '}
          ·{' '}
          {grouping === 'date' ? (
            <strong aria-current="true">last used</strong>
          ) : (
            <Link href={`${here({ by: 'date' })}#recent-sessions`}>last used</Link>
          )}
        </p>
        {history.kind === 'denied' ? (
          <p className="notice m-0" role="status">
            You no longer have access to this company&rsquo;s sessions.
          </p>
        ) : history.kind === 'stale' ? (
          <p className="notice m-0" role="status">
            This page link is from another list or sign-in.{' '}
            <Link href={here({})}>Show the first page</Link>.
          </p>
        ) : history.kind === 'unavailable' || !data ? (
          <p className="notice error m-0" role="alert">
            Your sessions could not be read. Nothing changed; reload to try again.
          </p>
        ) : data.pinned.length + data.items.length === 0 ? (
          <p className="m-0 text-muted-foreground">
            {sp.cursor
              ? 'No more sessions.'
              : archived
                ? 'No archived sessions. Archiving a session moves it here for everyone in it.'
                : 'No sessions yet. Start one above; sessions you start, or that someone shares with you, appear here.'}
          </p>
        ) : (
          <>
            {data.pinned.length > 0 && (
              <div className="list-group">
                <h3 className="list-group-head">
                  Pinned <span className="tabular-nums">{data.pinned.length}</span>
                </h3>
                <ol className="m-0 list-none p-0" aria-label="Pinned sessions, in your order">
                  {data.pinned.map((it) => (
                    <HistoryRow
                      key={it.session.id}
                      tenantId={tenantId}
                      companyId={companyId}
                      base={base}
                      item={it}
                      pinned={pinnedIds}
                      canPin
                    />
                  ))}
                </ol>
              </div>
            )}
            {groups.map((g) => (
              <div key={g.key} className="list-group">
                <h3 className="list-group-head">
                  {g.name} <span className="tabular-nums">{g.items.length}</span>
                </h3>
                <ul className="m-0 list-none p-0">
                  {g.items.map((it) => (
                    <HistoryRow
                      key={it.session.id}
                      tenantId={tenantId}
                      companyId={companyId}
                      base={base}
                      item={it}
                      pinned={pinnedIds}
                      canPin={pinnedIds.length < PINS_MAX}
                    />
                  ))}
                </ul>
              </div>
            ))}
            <ListPages
              label="Session pages"
              base={base}
              cursor={sp.cursor}
              nextCursor={data.nextCursor}
              anchor="recent-sessions"
              keep={keep}
            />
          </>
        )}
      </Section>
      {data && (
        <Section id="groups" title="Your groups" count={data.groups.length}>
          <p className="m-0 mb-3 max-w-[80ch] text-sm text-muted-foreground">
            Groups are yours alone: they organize sessions you can see and grant nobody anything.
            Archiving, restoring or deleting a group&rsquo;s sessions shows you exactly which
            sessions change, and your authority over each, before anything happens.
          </p>
          {data.groups.length === 0 ? (
            <p className="m-0 text-muted-foreground">No groups yet.</p>
          ) : (
            <ul className="m-0 grid list-none gap-3 p-0">
              {data.groups.map((g) => (
                <li key={g.id} className="border-b pb-3 [overflow-wrap:anywhere]">
                  <p className="m-0 font-medium">
                    {g.name}{' '}
                    <span className="text-sm font-normal text-muted-foreground tabular-nums">
                      · {g.sessionIds.length} {g.sessionIds.length === 1 ? 'session' : 'sessions'}
                    </span>
                  </p>
                  {g.sessionIds.length > 0 && (
                    <p className="m-0 text-sm text-muted-foreground">
                      {g.sessionIds
                        .map((id) => titleOf.get(id) ?? 'A session on another page')
                        .join(' · ')}
                    </p>
                  )}
                  <p className="m-0 mt-1 flex flex-wrap gap-x-4 text-sm">
                    <Link href={`${base}/groups/${encodeURIComponent(g.id)}`}>Edit group</Link>
                    {g.sessionIds.length > 0 && (
                      <>
                        <Link
                          href={`${base}/review?action=archive&group=${encodeURIComponent(g.id)}`}
                        >
                          Archive its sessions…
                        </Link>
                        <Link
                          href={`${base}/review?action=restore&group=${encodeURIComponent(g.id)}`}
                        >
                          Restore its sessions…
                        </Link>
                        <Link
                          href={`${base}/review?action=delete&group=${encodeURIComponent(g.id)}`}
                        >
                          Delete its sessions…
                        </Link>
                      </>
                    )}
                  </p>
                </li>
              ))}
            </ul>
          )}
          {all.length > 0 && (
            <div className="mt-4">
              <ActionForm
                id="new-group"
                action={createGroupAction.bind(null, tenantId, companyId)}
                idempotencyKey={randomUUID()}
                fields={[
                  {
                    kind: 'text',
                    name: 'name',
                    label: 'New group name',
                    required: true,
                    maxLength: GROUP_NAME_MAX,
                  },
                  {
                    kind: 'checkboxes',
                    name: 'sessionIds',
                    label: 'Sessions in it',
                    options: all.map((x) => ({ value: x.session.id, label: x.session.title })),
                  },
                ]}
                submit="Create group"
                pending="Creating…"
                secondary
              />
            </div>
          )}
        </Section>
      )}
    </>
  );
}
