import Link from 'next/link';
import type { Metadata } from 'next';
import { unstable_rethrow } from 'next/navigation';
import { Users } from 'lucide-react';
import { AgentRunHistory, Company, ProjectPage } from '@aicos/contracts';
import { ListPages, Mono, PageHead, Section, Strip } from '@/components/bits';
import { when } from '@/components/chrome';
import { FocusOnHash } from '@/components/keep-in-view';
import { ListPane, type PaneGroup } from '@/components/list-pane';
import { LiveRefresh } from '@/components/live-refresh';
import { StatusWord } from '@/components/map/status-word';
import { elapsed } from '@/components/time';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { api } from '@/server/api';
import { canManageCompanies, loadTenant, must } from '@/server/data';
import {
  GROUPS,
  UNAVAILABLE,
  anyLive,
  planHref,
  rosterFacts,
  rosterGroup,
  rosterLine,
  rosterStatus,
  teamHref,
  type RosterEntry,
} from './roster';
import { readRoster } from './roster-data';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Team' };

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v: string | undefined) => (v && UUID.test(v) ? v : undefined);
const text = (v: string | undefined) => (v && v.length <= 512 ? v : undefined);
const RUN_STATE: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  succeeded: 'Finished',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

type Row = { agentId: string; name: string; roleTitle: string; entry: RosterEntry };

/**
 * Cowork Team (DECISIONS.md §4 "02", Direction B "Team desk", Panes ADR-0213). The company's AI
 * employees grouped by what is true of them now; selecting one (`?agent=`) opens its record:
 * working now, waiting for a person and eligible to start as three facts, its live runs and
 * review waits as links to their records, and its run history (`GET /v1/agents/{id}/runs`).
 * "Plan with" carries only the employee's id to the Cowork composer, which checks it again.
 */
export default async function TeamPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{ agent?: string; project?: string; cursor?: string; runs?: string }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const project = id(sp.project);
  const cursor = text(sp.cursor);
  const agent = id(sp.agent);
  const T = { tenantId };
  const c = encodeURIComponent(companyId);
  const [tenant, company, projects, read] = await Promise.all([
    loadTenant(tenantId),
    api(Company, `/v1/companies/${c}`, T).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, T).then(must),
    readRoster(tenantId, companyId, { project, cursor }),
  ]);
  const base = `/t/${tenantId}`;
  const here = teamHref(tenantId, companyId);
  const projectName = projects.items.find((p) => p.id === project)?.name;
  const rows: Row[] =
    read.kind === 'ok'
      ? read.page.items.map((e) => ({ ...e, entry: e }))
      : read.kind === 'unavailable'
        ? (read.employees ?? []).map((e) => ({ ...e, entry: null }))
        : [];
  const selected = agent ? rows.find((r) => r.agentId === agent) : undefined;
  const writer = tenant.role !== 'auditor';
  const href = (a?: string) =>
    `${teamHref(tenantId, companyId, { agent: a, project, cursor })}${a ? '#employee' : ''}`;
  const live = anyLive(rows.map((r) => r.entry));

  const crumbs = (
    <nav aria-label="Breadcrumb" className="crumbs">
      <Link href={`${base}/c/${companyId}`}>{company.name}</Link> ›{' '}
      <Link href={`${base}/c/${companyId}/cowork`}>Cowork</Link> ›{' '}
      {selected ? (
        <>
          <Link href={href()}>Team</Link> › <span aria-current="page">{selected.name}</span>
        </>
      ) : (
        <span aria-current="page">Team</span>
      )}
    </nav>
  );

  const filter = projects.items.length > 0 && (
    <form
      method="get"
      action={`${here}#team-h`}
      aria-label="Choose which projects count"
      className="mb-5 flex flex-wrap items-end gap-3 border-l-2 border-border-strong py-1 pl-4"
    >
      {selected && <input type="hidden" name="agent" value={selected.agentId} />}
      <div className="field min-w-44 flex-1 sm:max-w-64">
        <label htmlFor="team-project">Count work in</label>
        <select id="team-project" name="project" defaultValue={project ?? ''}>
          <option value="">Every project</option>
          {projects.items.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>
      <Button type="submit" variant="outline" size="lg">
        Show team
      </Button>
    </form>
  );

  const notices = (
    <>
      {read.kind === 'stale' && (
        <p className="notice" role="status">
          That page belonged to another project filter or an earlier view.{' '}
          <Link href={teamHref(tenantId, companyId, { project })}>Start from the first page</Link>.
        </p>
      )}
      {read.kind === 'unavailable' && (
        <div className="notice error" role="alert">
          <p className="m-0">
            <strong>Status unavailable.</strong> The roster could not be read, so nobody below is
            shown as working, waiting or idle. <Link href={href(selected?.agentId)}>Try again</Link>
          </p>
          {!read.employees && (
            <p className="m-0 mt-1 text-[13px]">
              The list of AI employees could not be read either.
            </p>
          )}
        </div>
      )}
    </>
  );

  const observed =
    read.kind === 'ok' ? (
      <span className="tabular-nums">
        <span className="text-muted-foreground">Observed</span> {when(read.page.observedAt)}
      </span>
    ) : null;

  if (!selected)
    return (
      <>
        <LiveRefresh active={live} intervalMs={5000} />
        {crumbs}
        <PageHead
          title="Team"
          meta={
            <>
              {observed}
              {projectName && (
                <span>
                  <span className="text-muted-foreground">Counting</span> {projectName}
                </span>
              )}
            </>
          }
          lede="Who is working now, whose finished work waits for a person, and who can start new work. Choose an employee to see their assignments and plan with them."
        />
        {filter}
        {notices}
        {agent && (
          <p className="notice" role="status">
            That employee is not on this page of the team.{' '}
            <Link href={`${base}/c/${companyId}/agents#agent-${agent}`}>Open AI employees</Link>
          </p>
        )}
        {read.kind === 'ok' && rows.length === 0 ? (
          <Empty className="py-16">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Users aria-hidden="true" />
              </EmptyMedia>
              <EmptyTitle>
                <h2 className="m-0 text-base font-medium">No AI employees yet</h2>
              </EmptyTitle>
              <EmptyDescription>
                {canManageCompanies(tenant.role)
                  ? `Hire an AI employee for ${company.name} to plan and run work.`
                  : `Owners and admins hire AI employees for ${company.name}.`}
              </EmptyDescription>
            </EmptyHeader>
            {canManageCompanies(tenant.role) && (
              <EmptyContent>
                <Link
                  href={`${base}/c/${companyId}/agents`}
                  className={buttonVariants({ variant: 'outline' })}
                >
                  Open AI employees
                </Link>
              </EmptyContent>
            )}
          </Empty>
        ) : (
          rows.length > 0 && (
            <section aria-labelledby="team-h">
              <h2 id="team-h" className="sr-only">
                AI employees
              </h2>
              <div className="inbox">
                {GROUPS.map((g) => {
                  const inGroup = rows.filter((r) => rosterGroup(r.entry) === g);
                  if (!inGroup.length) return null;
                  return (
                    <div key={g} className="list-group">
                      <p className="list-group-head">
                        {g} <span className="tabular-nums">{inGroup.length}</span>
                      </p>
                      <ul>
                        {inGroup.map((r) => (
                          <li key={r.agentId} className="inbox-row">
                            <div className="min-w-0">
                              <Link className="inbox-title break-words" href={href(r.agentId)}>
                                {r.name}
                              </Link>
                              <span className="block text-[13px] break-words text-muted-foreground">
                                {r.entry ? rosterLine(r.entry) : r.roleTitle}
                              </span>
                            </div>
                            <StatusWord status={rosterStatus(r.entry)} />
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                })}
              </div>
              {read.kind === 'ok' && (
                <ListPages
                  label="Team pages"
                  base={here}
                  cursor={cursor}
                  nextCursor={read.page.nextCursor}
                  anchor="team-h"
                  keep={project ? { project } : {}}
                />
              )}
            </section>
          )
        )}
      </>
    );

  // The selected employee's record, with the team beside it from 1280 px.
  const e = selected.entry;
  const facts = rosterFacts(e, projectName);
  const runsCursor = text(sp.runs);
  const history = await api(
    AgentRunHistory,
    `/v1/agents/${encodeURIComponent(selected.agentId)}/runs?limit=10${
      runsCursor ? `&cursor=${encodeURIComponent(runsCursor)}` : ''
    }`,
    T,
  ).catch((err: unknown) => {
    unstable_rethrow(err);
    return null;
  });
  const groups: PaneGroup[] = GROUPS.map((g) => ({
    name: g,
    items: rows
      .filter((r) => rosterGroup(r.entry) === g)
      .map((r) => ({
        id: r.agentId,
        href: href(r.agentId),
        title: r.name,
        right: rosterStatus(r.entry).word,
      })),
  }));
  const canPlan = e !== null && e.eligibility.state === 'eligible' && writer;
  const keepQ: Record<string, string> = { agent: selected.agentId };
  if (project) keepQ.project = project;
  if (cursor) keepQ.cursor = cursor;

  return (
    <>
      <LiveRefresh active={live} intervalMs={5000} />
      {crumbs}
      <div className="pane-split">
        <div className="pane-record">
          <FocusOnHash key={selected.agentId} id="employee" />
          <div id="employee" aria-label={`${selected.name}, AI employee`} role="region">
            <PageHead
              title={selected.name}
              meta={
                <>
                  <StatusWord status={rosterStatus(e)} />
                  <span>{selected.roleTitle}</span>
                  {e?.modelRoute && <Mono>{e.modelRoute}</Mono>}
                  {e?.execution === 'pool' && <span>Private worker pool</span>}
                  {observed}
                </>
              }
              readOnly={writer ? undefined : 'Read-only: owners, admins and members plan work.'}
              actions={
                <>
                  {canPlan && (
                    <Link
                      href={planHref(tenantId, companyId, selected.agentId)}
                      className={buttonVariants()}
                    >
                      Plan with {selected.name}
                    </Link>
                  )}
                  <Link
                    href={`${base}/c/${companyId}/agents#agent-${selected.agentId}`}
                    className={buttonVariants({ variant: 'outline' })}
                  >
                    Open in AI employees
                  </Link>
                </>
              }
            />
          </div>
          {filter}
          {notices}
          <Strip
            label={`What is true of ${selected.name} now`}
            bays={[
              { label: 'Working now', value: facts.working },
              { label: 'Waiting for a person', value: facts.waiting },
              { label: 'Eligible to start', value: facts.eligible },
            ]}
          />
          {e && e.eligibility.state === 'ineligible' && writer && (
            <p className="mt-3 text-[13px] text-muted-foreground">
              Planning with {selected.name} is not offered while this is true.{' '}
              <Link href={`${base}/c/${companyId}/agents#agent-${selected.agentId}`}>
                Change it in AI employees
              </Link>
            </p>
          )}
          {e && (
            <>
              <Section id="working-h" title="Working now" count={e.queued + e.running}>
                {e.runs.length === 0 ? (
                  <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
                    No run of {selected.name} is queued or running
                    {projectName ? ` in ${projectName}` : ''}.
                  </p>
                ) : (
                  <ul className="m-0 list-none p-0">
                    {e.runs.map((r) => (
                      <li key={r.runId} className="inbox-row">
                        <div className="min-w-0">
                          <Link className="inbox-title break-words" href={`${base}/run/${r.runId}`}>
                            {r.taskTitle}
                          </Link>
                          <span className="block text-[13px] text-muted-foreground">
                            {r.projectName} · {RUN_STATE[r.state]}, queued {elapsed(r.createdAt)}{' '}
                            ago
                          </span>
                        </div>
                        <span className="inbox-age">{RUN_STATE[r.state]}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {e.queued + e.running > e.runs.length && (
                  <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
                    The latest {e.runs.length} are listed; run history below has every run.
                  </p>
                )}
              </Section>
              <Section id="waiting-h" title="Waiting for a person" count={e.waiting}>
                {e.waits.length === 0 ? (
                  <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
                    No finished work of {selected.name} waits for review
                    {projectName ? ` in ${projectName}` : ''}.
                  </p>
                ) : (
                  <ul className="m-0 list-none p-0">
                    {e.waits.map((w) => (
                      <li key={w.reviewId} className="inbox-row">
                        <div className="min-w-0">
                          <Link
                            className="inbox-title break-words"
                            href={`${base}/task/${w.taskId}`}
                          >
                            {w.taskTitle}
                          </Link>
                          <span className="block text-[13px] text-muted-foreground">
                            {w.projectName} · waits for review
                            {w.runId && (
                              <>
                                {' '}
                                · <Link href={`${base}/run/${w.runId}`}>the run</Link>
                              </>
                            )}
                          </span>
                        </div>
                        <span className="inbox-age">{elapsed(w.since)}</span>
                      </li>
                    ))}
                  </ul>
                )}
                {e.waiting > e.waits.length && (
                  <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
                    The oldest {e.waits.length} are listed.
                  </p>
                )}
              </Section>
            </>
          )}
          <Section id="history-h" title="Run history">
            {!history ? (
              <p className="m-0 px-4 py-2 text-[13px]" role="status">
                <StatusWord status={UNAVAILABLE} />{' '}
                <span className="text-muted-foreground">The run history could not be read.</span>
              </p>
            ) : !history.ok ? (
              <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground" role="status">
                {history.problem.code === 'invalid_cursor'
                  ? 'That page of the run history is out of date.'
                  : history.problem.detail}{' '}
                <Link
                  href={`${teamHref(tenantId, companyId, { agent: selected.agentId, project, cursor })}#history-h`}
                >
                  Show the latest runs
                </Link>
              </p>
            ) : history.data.items.length === 0 ? (
              <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground">
                {selected.name} has not run yet.
              </p>
            ) : (
              <>
                <p className="m-0 px-4 py-2 text-[13px] text-muted-foreground tabular-nums">
                  {history.data.totals.runs.toLocaleString('en')} runs ·{' '}
                  {history.data.totals.succeeded.toLocaleString('en')} finished ·{' '}
                  {history.data.totals.failed.toLocaleString('en')} failed, across{' '}
                  {history.data.totals.projects.toLocaleString('en')}{' '}
                  {history.data.totals.projects === 1 ? 'project' : 'projects'}
                </p>
                <ul className="m-0 list-none p-0">
                  {history.data.items.map((r) => (
                    <li key={r.id} className="inbox-row">
                      <div className="min-w-0">
                        <Link className="inbox-title break-words" href={`${base}/run/${r.id}`}>
                          {r.taskTitle}
                        </Link>
                        <span className="block text-[13px] text-muted-foreground">
                          {r.projectName} · {RUN_STATE[r.state] ?? r.state}
                        </span>
                      </div>
                      <span className="inbox-age">{when(r.createdAt)}</span>
                    </li>
                  ))}
                </ul>
                <ListPages
                  label="Run history pages"
                  base={here}
                  cursor={runsCursor}
                  nextCursor={history.data.nextCursor}
                  anchor="history-h"
                  param="runs"
                  keep={keepQ}
                />
              </>
            )}
          </Section>
        </div>
        <ListPane
          label={`AI employees of ${company.name}`}
          title="Team"
          href={here}
          count={rows.length}
          groups={groups}
          currentId={selected.agentId}
        />
      </div>
    </>
  );
}
