import Link from 'next/link';
import type { z } from 'zod';
import { unstable_rethrow } from 'next/navigation';
import { AgentList, ChangesPage } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { personLabel, type People } from '@/components/person';
import { api } from '@/server/api';
import { attempt, type Read } from '../work/read';
import { activityHref, activityText, newestFirst, type Activity } from './model';

const HOUR = 3_600_000;
/** The start of a window that ends now (read per request; these pages are dynamic). */
export const windowStart = (ms: number) => new Date(Date.now() - ms).toISOString();
type ChangesPageData = z.infer<typeof ChangesPage>;

/** Who did it, by name: a person of the tenant, the AI employee the run names, or the system. */
function who(i: Activity, people: People, agents: Map<string, string>) {
  if (i.actorType === 'human') return personLabel(i.actorId, people);
  const d = i.detail;
  if (
    i.actorType === 'agent' &&
    (d.kind === 'run_queued' || d.kind === 'run_started' || d.kind === 'run_outcome')
  )
    return d.agentName;
  if (i.actorType === 'agent') return agents.get(i.actorId) ?? 'An AI employee';
  return 'The system';
}

function Line({
  tenantId,
  i,
  people,
  agents,
}: {
  tenantId: string;
  i: Activity;
  people: People;
  agents: Map<string, string>;
}) {
  const href = activityHref(tenantId, i);
  const text = activityText(i);
  return (
    <li
      id={`activity-${i.source.type}-${i.source.id}`}
      className="inbox-row scroll-mt-24"
      data-source={`${i.source.type}:${i.source.id}`}
    >
      <div className="min-w-0">
        <span className="font-medium">{who(i, people, agents)}</span>{' '}
        {href ? (
          <Link className="inbox-title font-normal" href={href}>
            {text}
          </Link>
        ) : (
          <span>{text}</span>
        )}
        <span className="block text-[13px] text-muted-foreground">{i.project.name}</span>
      </div>
      <time className="inbox-age" dateTime={i.at}>
        {when(i.at)}
      </time>
    </li>
  );
}

/** States every activity read can end in, apart from rows: each says what actually happened. */
export function ActivityState({ read, empty }: { read: Read<unknown>; empty: string }) {
  if (read.kind === 'denied')
    return (
      <p className="notice" role="status">
        You can’t see this company’s activity. Your access may have changed; ask an owner.
      </p>
    );
  if (read.kind === 'stale')
    return (
      <p className="notice" role="status">
        That page belonged to an earlier window. Start the window again.
      </p>
    );
  if (read.kind === 'unavailable')
    return (
      <p className="notice error" role="alert">
        Activity couldn’t be read just now. Nothing was changed; try again in a moment.
      </p>
    );
  return <p className="m-0 px-4 py-3 text-muted-foreground">{empty}</p>;
}

export type ActivityProps = {
  tenantId: string;
  companyId: string;
  people: People;
};

async function agentNames(companyId: string, tenantId: string) {
  const r = await attempt(
    () => api(AgentList, `/v1/companies/${encodeURIComponent(companyId)}/agents`, { tenantId }),
    unstable_rethrow,
  );
  return new Map(r.kind === 'ok' ? r.data.items.map((a) => [a.id, a.name]) : []);
}

/** At most this many pages are read for the latest lines; a busier day says so instead. */
const SUMMARY_PAGES = 3;

/**
 * The latest activity of the last 24 hours (Cowork 03), newest first, for the Cowork landing. The
 * Changes feed is read oldest first, so the latest lines are only shown when the whole day was
 * read; otherwise it says the day was busy and links to the full activity, rather than presenting
 * older lines as the latest.
 */
export async function ActivitySummary({
  tenantId,
  companyId,
  people,
  limit = 5,
}: ActivityProps & { limit?: number }) {
  const c = encodeURIComponent(companyId);
  const since = windowStart(24 * HOUR);
  const all: Activity[] = [];
  let read: Read<unknown> = { kind: 'ok', data: null };
  let cursor: string | null = null;
  let pages = 0;
  do {
    const q: URLSearchParams = new URLSearchParams({
      since,
      limit: '100',
      ...(cursor ? { cursor } : {}),
    });
    const r: Read<ChangesPageData> = await attempt(
      () => api(ChangesPage, `/v1/companies/${c}/changes?${q}`, { tenantId }),
      unstable_rethrow,
    );
    if (r.kind !== 'ok') {
      read = r;
      break;
    }
    all.push(...r.data.items);
    cursor = r.data.nextCursor;
    pages++;
  } while (cursor && pages < SUMMARY_PAGES);
  const full = `/t/${tenantId}/c/${companyId}/cowork/activity`;
  const agents = await agentNames(companyId, tenantId);
  return (
    <section className="sec" aria-labelledby="cowork-activity-h">
      <div className="sec-head">
        <h2 id="cowork-activity-h">Activity</h2>
        <div className="sec-action">
          <Link href={full}>All activity</Link>
        </div>
      </div>
      <div className="sec-body">
        {read.kind !== 'ok' ? (
          <ActivityState read={read} empty="" />
        ) : cursor ? (
          <p className="m-0 px-4 py-3 text-muted-foreground">
            More happened in the last 24 hours than fits here.{' '}
            <Link href={full}>Read it in order</Link>.
          </p>
        ) : all.length === 0 ? (
          <ActivityState read={read} empty="Nothing happened in the last 24 hours." />
        ) : (
          <ul className="inbox m-0 list-none p-0">
            {newestFirst(all)
              .slice(0, limit)
              .map((i) => (
                <Line
                  key={`${i.source.type}:${i.source.id}`}
                  tenantId={tenantId}
                  i={i}
                  people={people}
                  agents={agents}
                />
              ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export const ACTIVITY_WINDOWS = [
  { value: '24h', text: 'Last 24 hours', ms: 24 * HOUR },
  { value: '7d', text: 'Last 7 days', ms: 168 * HOUR },
  { value: '30d', text: 'Last 30 days', ms: 720 * HOUR },
] as const;

/**
 * The full activity of one window, oldest first, one page at a time (the Changes paging session:
 * its upper bound is fixed by the first page, so a later page never skips or repeats a line).
 */
export async function ActivityLog({
  tenantId,
  companyId,
  people,
  since,
  cursor,
  here,
}: ActivityProps & {
  since: string;
  cursor: string | undefined;
  /** This page's URL with the window chosen (no cursor), for paging links. */
  here: (cursor?: string) => string;
}) {
  const c = encodeURIComponent(companyId);
  const q = new URLSearchParams({ since, limit: '50', ...(cursor ? { cursor } : {}) });
  const [read, agents] = await Promise.all([
    attempt(
      () => api(ChangesPage, `/v1/companies/${c}/changes?${q}`, { tenantId }),
      unstable_rethrow,
    ),
    agentNames(companyId, tenantId),
  ]);
  if (read.kind !== 'ok')
    return (
      <>
        <ActivityState read={read} empty="" />
        {read.kind === 'stale' && (
          <p>
            <Link href={here()}>Start this window again</Link>
          </p>
        )}
      </>
    );
  const page = read.data;
  return (
    <section className="sec" aria-labelledby="activity-h">
      <div className="sec-head">
        <h2 id="activity-h">
          {when(page.window.since)} to {when(page.window.until)}
          {cursor ? ', continued' : ''}
        </h2>
      </div>
      <div className="sec-body">
        {page.items.length === 0 ? (
          <ActivityState
            read={read}
            empty={cursor ? 'Nothing more in this window.' : 'Nothing happened in this window.'}
          />
        ) : (
          <ul className="inbox m-0 list-none p-0">
            {page.items.map((i) => (
              <Line
                key={`${i.source.type}:${i.source.id}`}
                tenantId={tenantId}
                i={i}
                people={people}
                agents={agents}
              />
            ))}
          </ul>
        )}
        {(cursor || page.nextCursor) && (
          <nav
            aria-label="Activity pages"
            className="flex flex-wrap items-center justify-end gap-4 border-t px-4 py-3"
          >
            {cursor && <Link href={here()}>From the start</Link>}
            {page.nextCursor && <Link href={here(page.nextCursor)}>Later activity</Link>}
          </nav>
        )}
      </div>
    </section>
  );
}
