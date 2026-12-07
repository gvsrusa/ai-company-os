import Link from 'next/link';
import type { ReactNode } from 'react';
import { unstable_rethrow } from 'next/navigation';
import { CoworkWorkPage, TaskEvidence } from '@aicos/contracts';
import { ListPages, StatusBadge, Strip } from '@/components/bits';
import { when } from '@/components/chrome';
import { ListPane } from '@/components/list-pane';
import { LiveRefresh } from '@/components/live-refresh';
import { personLabel, type People } from '@/components/person';
import { elapsed } from '@/components/time';
import { api } from '@/server/api';
import { attempt, type Read } from './read';
import { eventHref, groupWork, outcomeLink, workLine, type WorkItem, type WorkPage } from './model';

export type WorkView = 'active' | 'finished';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The query a Cowork page reads from its URL: `view`, `work` (the open task) and `workCursor`.
 * Unknown or malformed values fall back to the defaults rather than reaching the API.
 */
export function workParams(sp: { view?: string; work?: string; workCursor?: string }) {
  return {
    view: (sp.view === 'finished' ? 'finished' : 'active') as WorkView,
    open: sp.work && UUID.test(sp.work) ? sp.work.toLowerCase() : undefined,
    cursor: sp.workCursor && sp.workCursor.length <= 512 ? sp.workCursor : undefined,
  };
}

/** Reads one page of the company work inbox through the BFF (Cowork 03). */
export function loadWork(
  tenantId: string,
  companyId: string,
  q: { view: WorkView; cursor?: string | undefined; project?: string | undefined },
): Promise<Read<WorkPage>> {
  const sp = new URLSearchParams({ view: q.view, limit: '50' });
  if (q.cursor) sp.set('cursor', q.cursor);
  if (q.project) sp.set('project', q.project);
  return attempt(
    () =>
      api(CoworkWorkPage, `/v1/companies/${encodeURIComponent(companyId)}/cowork/work?${sp}`, {
        tenantId,
      }),
    unstable_rethrow,
  );
}

/** A record the summary links to, or a plain statement when no such record exists. */
function Fact({ href, children }: { href: string | null; children: string }) {
  return href ? <Link href={href}>{children}</Link> : <span>{children}</span>;
}

/**
 * The open task's summary (Panes record beside the list, from 1280 px). Evidence is read again
 * here, so a record revoked or removed since the list was read shows as unavailable, and "no
 * evidence recorded" is only said after a successful read that found none.
 */
export async function SelectedWork({
  tenantId,
  item,
  people,
}: {
  tenantId: string;
  item: WorkItem;
  people: People;
}) {
  const evidence = await attempt(
    () => api(TaskEvidence, `/v1/tasks/${encodeURIComponent(item.task.id)}/evidence`, { tenantId }),
    unstable_rethrow,
  );
  const run = item.latestRun;
  const outcome = outcomeLink(tenantId, item);
  const taskHref = `/t/${tenantId}/task/${item.task.id}`;
  const enteredBy = item.entered
    ? item.entered.actorType === 'human'
      ? personLabel(item.entered.actorId, people)
      : item.entered.actorType === 'agent'
        ? (run?.agent.name ?? 'An AI employee')
        : 'The system'
    : null;
  return (
    <div className="grid gap-3 pt-1 max-xl:hidden" aria-label="Selected task">
      <p className="m-0 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
        <span>Task · {item.project.name}</span>
        <StatusBadge status={item.task.state} />
      </p>
      <Strip
        label="Task facts"
        bays={[
          {
            label: 'Employee',
            value: run?.agent.name ?? item.assignee?.name ?? 'Nobody assigned',
          },
          {
            label: 'Reviewer',
            value: item.reviewerUserId ? personLabel(item.reviewerUserId, people) : 'Not named',
          },
          {
            label: 'In this state',
            value:
              item.entered && enteredBy ? (
                <Fact
                  href={`/t/${tenantId}/task/${item.task.id}?tab=history#transition-${item.entered.transitionId}`}
                >
                  {`Since ${when(item.entered.at)}, by ${enteredBy}`}
                </Fact>
              ) : (
                'Since it was created'
              ),
          },
          {
            label: 'Evidence',
            value:
              evidence.kind === 'ok' ? (
                evidence.data.evidence.length === 0 ? (
                  'None recorded'
                ) : (
                  <Link href={`${taskHref}?tab=evidence#evidence-h`}>
                    {evidence.data.evidence.length === 1
                      ? '1 record'
                      : `${evidence.data.evidence.length} records`}
                  </Link>
                )
              ) : evidence.kind === 'denied' ? (
                'Not available to you'
              ) : (
                'Couldn’t be read'
              ),
          },
          { label: 'Version', value: String(item.task.version), mono: true },
        ]}
      />
      {run ? (
        <p className="m-0 text-[13px] text-muted-foreground">
          Latest run: <Link href={`/t/${tenantId}/run/${run.id}`}>{run.agent.name}</Link>, queued{' '}
          {when(run.queuedAt)}
          {run.started ? (
            <>
              ,{' '}
              <Link href={eventHref(tenantId, run.id, run.started.place)}>
                started {when(run.started.at)}
              </Link>
            </>
          ) : (
            ', no start recorded'
          )}
          {run.endedAt && `, ended ${when(run.endedAt)}`}
        </p>
      ) : (
        <p className="m-0 text-[13px] text-muted-foreground">No run yet.</p>
      )}
      <p className="m-0 flex flex-wrap gap-x-4 gap-y-1">
        <Link href={taskHref}>Open task</Link>
        {outcome && <Link href={outcome.href}>{outcome.text}</Link>}
      </p>
    </div>
  );
}

/** What a failed, denied or stale inbox read says (an empty list is said by the list itself). */
function WorkState({ read, restart }: { read: Read<WorkPage>; restart: string }) {
  if (read.kind === 'denied')
    return (
      <p className="notice" role="status">
        You can’t see this company’s work. Your access may have changed; ask an owner.
      </p>
    );
  if (read.kind === 'stale')
    return (
      <p className="notice" role="status">
        That page of work belonged to another list. <Link href={restart}>Start from the top</Link>.
      </p>
    );
  return (
    <p className="notice error" role="alert">
      Work couldn’t be read just now. Nothing was changed; try again in a moment.
    </p>
  );
}

/**
 * The company work inbox (Cowork 03, mockup A): tasks grouped by state, the open one summarised
 * beside the list from 1280 px (Panes: the list pane; narrower, every row in place, its summary
 * one click away on the task). Selection, view and page live in the URL, so Back, refresh and
 * keyboard (J/K in the list, Enter to open) keep the reader's place. Re-reads while work runs.
 */
export async function CoworkWork({
  tenantId,
  companyId,
  people,
  base,
  searchParams,
  keep = {},
  children,
}: {
  tenantId: string;
  companyId: string;
  people: People;
  /** The page this inbox is mounted on (the Cowork landing). */
  base: string;
  searchParams: { view?: string; work?: string; workCursor?: string };
  /** Other query parameters of the host page to keep on every link. */
  keep?: Record<string, string>;
  /** Shown above the list on the record side (the landing's composer). */
  children?: ReactNode;
}) {
  const { view, open, cursor } = workParams(searchParams);
  const read = await loadWork(tenantId, companyId, { view, cursor });
  const link = (extra: Record<string, string>, anchor = 'cowork-work-h') => {
    const q = new URLSearchParams({
      ...keep,
      ...(view === 'finished' ? { view } : {}),
      ...(cursor ? { workCursor: cursor } : {}),
      ...extra,
    });
    const s = q.toString();
    return `${base}${s ? `?${s}` : ''}#${anchor}`;
  };
  const restart = `${base}?${new URLSearchParams({ ...keep, ...(view === 'finished' ? { view } : {}) })}#cowork-work-h`;
  const page = read.kind === 'ok' ? read.data : null;
  const selected = page && (page.items.find((i) => i.task.id === open) ?? page.items[0]);
  const live = Boolean(
    page?.items.some((i) => i.latestRun?.state === 'queued' || i.latestRun?.state === 'running'),
  );
  const groups = page ? groupWork(page) : [];
  const viewTabs = (
    <nav aria-label="Which work" className="flex gap-4 text-sm">
      {(['active', 'finished'] as const).map((v) => (
        <Link
          key={v}
          href={`${base}?${new URLSearchParams({ ...keep, ...(v === 'finished' ? { view: v } : {}) })}#cowork-work-h`}
          aria-current={v === view ? 'page' : undefined}
          className="text-muted-foreground no-underline hover:text-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
        >
          {v === 'active' ? 'Open work' : 'Finished'}
        </Link>
      ))}
    </nav>
  );
  return (
    <div className="pane-split">
      <div className="pane-record">
        {children}
        <section className="sec" aria-labelledby="cowork-work-h">
          <div className="sec-head">
            <h2 id="cowork-work-h">Work</h2>
            <div className="sec-action">{viewTabs}</div>
          </div>
          <div className="sec-body">
            {!page ? (
              <WorkState read={read} restart={restart} />
            ) : page.items.length === 0 ? (
              <p className="m-0 px-4 py-3 text-muted-foreground">
                {cursor
                  ? 'Nothing more on later pages.'
                  : view === 'finished'
                    ? 'No work has been accepted or cancelled yet.'
                    : 'No open work. Nothing is proposed, ready, running or waiting for review.'}
              </p>
            ) : (
              <div className="inbox">
                {groups
                  .filter((g) => g.items.length > 0)
                  .map((g) => (
                    <div key={g.name} className="list-group">
                      <p className="list-group-head">
                        {g.name} <span className="tabular-nums">{g.total}</span>
                      </p>
                      <ul>
                        {g.items.map((i) => {
                          const isOpen = i.task.id === selected?.task.id;
                          return (
                            <li
                              key={i.task.id}
                              id={`work-${i.task.id}`}
                              className="inbox-row scroll-mt-24"
                              data-open={isOpen || undefined}
                            >
                              <div className="min-w-0">
                                <Link
                                  className="inbox-title [overflow-wrap:anywhere]"
                                  href={`/t/${tenantId}/task/${i.task.id}`}
                                >
                                  {i.task.title}
                                </Link>
                                <span className="block text-[13px] text-muted-foreground">
                                  {[i.project.name, workLine(i)].filter(Boolean).join(' · ')}
                                </span>
                                {isOpen && (
                                  <SelectedWork tenantId={tenantId} item={i} people={people} />
                                )}
                              </div>
                              <StatusBadge status={i.task.state} />
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ))}
              </div>
            )}
            {page && (
              <ListPages
                label="Work pages"
                base={base}
                cursor={cursor}
                nextCursor={page.nextCursor}
                anchor="cowork-work-h"
                param="workCursor"
                keep={{ ...keep, ...(view === 'finished' ? { view } : {}) }}
              />
            )}
          </div>
        </section>
      </div>
      {page && page.items.length > 0 && (
        <ListPane
          label="Work in this company"
          title={view === 'finished' ? 'Finished work' : 'Open work'}
          href={restart}
          count={page.counts.reduce((n, c) => n + c.count, 0)}
          currentId={selected?.task.id}
          groups={groups.map((g) => ({
            name: g.name,
            items: g.items.map((i) => ({
              id: i.task.id,
              href: link({ work: i.task.id }, `work-${i.task.id}`),
              title: i.task.title,
              state: i.task.state,
              right: i.entered ? elapsed(i.entered.at) : undefined,
            })),
          }))}
          foot={page.nextCursor ? 'More work on the next page.' : undefined}
        />
      )}
      <LiveRefresh active={live} intervalMs={5000} />
    </div>
  );
}
