import Link from 'next/link';
import type { z } from 'zod';
import { History } from 'lucide-react';
import { AgentList, ChangesPage, Company, ProjectPage } from '@aicos/contracts';
import { ActionForm } from '@/components/action-form';
import { label, when } from '@/components/chrome';
import { markChangesReviewedAction } from '@/app/changes-actions';
import { Section, StatusBadge } from '@/components/bits';
import { SectionTitle } from '@/components/catalog-bits';
import { personLabel, type People } from '@/components/person';
import { Button } from '@/components/ui/button';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Changes since' };

export const dynamic = 'force-dynamic';

type Page = z.infer<typeof ChangesPage>;
type Item = Page['items'][number];

const HOUR = 3_600_000;
/** Windows a reader picks from; the first is the default. */
const WINDOWS = [
  { value: '24h', text: 'Last 24 hours', ms: 24 * HOUR },
  { value: '12h', text: 'Last 12 hours', ms: 12 * HOUR },
  { value: '3d', text: 'Last 3 days', ms: 72 * HOUR },
  { value: '7d', text: 'Last 7 days', ms: 168 * HOUR },
  { value: '14d', text: 'Last 14 days', ms: 336 * HOUR },
  { value: '30d', text: 'Last 30 days', ms: 720 * HOUR },
] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
/** The start of a window that ends now (read per request; pages are dynamic). */
const startOf = (ms: number) => new Date(Date.now() - ms).toISOString();
/** The API's longest window (CHANGES_MAX_WINDOW_DAYS): a previous period never spans more. */
const MAX_SPAN = 90 * 24 * HOUR;
/**
 * ADR-0140: the period just before a window, `(earlier, boundary]` where the boundary is this
 * window's start, so an entry exactly on it belongs to the earlier period only. As long as the
 * window (at most the API's maximum span).
 */
function previousOf(w: { since: string; until: string }) {
  const start = Date.parse(w.since);
  const span = Math.min(Math.max(Date.parse(w.until) - start, HOUR), MAX_SPAN);
  return { since: new Date(start - span).toISOString(), until: w.since };
}
/**
 * The period of the same length just after an earlier window, or null when it would reach now
 * (the latest window is then the next one).
 */
function nextOf(w: { since: string; until: string }) {
  const end = Date.parse(w.until);
  const span = end - Date.parse(w.since);
  return end + span < Date.now()
    ? { since: w.until, until: new Date(end + span).toISOString() }
    : null;
}
const words = (s: string) => s.replace(/_/g, ' ');

const OUTCOME: Record<string, { status: string; text: string }> = {
  completed_unverified: { status: 'completed', text: 'Finished, not yet accepted' },
  failed: { status: 'failed', text: 'Failed' },
  dispatch_failed: { status: 'failed', text: 'Could not start' },
  cancelled: { status: 'cancelled', text: 'Cancelled' },
  budget_exhausted: { status: 'failed', text: 'Ran out of budget' },
};

/** Observed CI check states as the badge's outcome words (colour only for outcomes). */
const CHECK: Record<string, string> = {
  success: 'succeeded',
  failure: 'failed',
  pending: 'pending',
};

/** What the entry links to: the task, run, pull request, brief or request it was read from. */
function href(base: string, i: Item) {
  switch (i.subject.type) {
    case 'task':
      return questionHref(base, i) ?? `${base}/task/${i.subject.id}`;
    case 'agent_run':
      // ADR-0193: an owner's closure opens the recorded decision on the run.
      if (i.detail.kind === 'run_outcome' && i.detail.closedBy)
        return `${base}/run/${i.subject.id}#abandon-h`;
      // Cowork 03 (ADR-0149): the exact event, on the timeline page that holds it.
      if ('place' in i.detail && i.detail.place)
        return `${base}/run/${i.subject.id}?after=${i.detail.place.pageAfter}#event-${i.detail.place.seq}`;
      return `${base}/run/${i.subject.id}`;
    case 'pull_request':
      return i.task ? `${base}/task/${i.task.id}?tab=evidence#pr-${i.subject.id}` : null;
    case 'design_brief':
      return `${base}/design/${i.subject.id}`;
    case 'capability_request':
      return `${base}/cr/${i.subject.id}`;
    case 'requirement':
      return `${base}/r/${i.subject.id}`;
    case 'plan_draft':
      return planHref(base, i);
  }
}

/**
 * ADR-0158: a plan-review entry opens its exchange on the draft (the objective's page shows the
 * question and answer to those who may read them); the group heading opens the draft itself.
 */
function planHref(base: string, i: Item, exchange = true): string | null {
  const d = i.detail;
  if (d.kind !== 'plan_review_requested' && d.kind !== 'plan_review_returned') return null;
  const q = new URLSearchParams({ draft: d.draftId });
  return `${base}/o/${d.objective.id}?${q}#${exchange ? `exchange-${d.assignmentId}` : 'plan-h'}`;
}

/**
 * ADR-0188: a task review handoff opens its exact question on the task: in the review section
 * while that review is the task's current one, else in the task's history (an earlier review).
 */
function questionHref(base: string, i: Item): string | null {
  const d = i.detail;
  if (
    d.kind !== 'task_review_asked' &&
    d.kind !== 'task_review_redirected' &&
    d.kind !== 'task_review_answered' &&
    d.kind !== 'task_review_returned'
  )
    return null;
  return `${base}/task/${i.subject.id}${d.current ? '' : '?tab=history'}#review-question-${d.questionId}`;
}

/** ADR-0126: a requirement's key as its entries name it (the group heading leads with it). */
function requirementKey(i: Item): string | null {
  const d = i.detail;
  switch (d.kind) {
    case 'requirement_agreed':
    case 'requirement_replaced':
    case 'requirement_dropped':
      return d.key;
    case 'requirement_tasks_carried':
      return d.successor.key;
    default:
      return null;
  }
}

/** ADR-0188: an exchange of a review the task is no longer in. */
const earlier = (current: boolean) => (current ? '' : ', an earlier review');

const versions = (from: number | null, to: number) =>
  from === null ? `Now at version ${to}` : `Version ${from} → ${to}`;

/** The change in a few words, plus the recorded reason or failure, as plain text. */
function describe(
  base: string,
  i: Item,
  people: People,
): {
  text: string;
  note: string | null;
  status?: [string, string];
  /** Further records the entry names (another requirement's trace). */
  links?: { href: string; text: string }[];
} {
  const d = i.detail;
  switch (d.kind) {
    case 'task_transition':
      // A person's acceptance; the run's own outcome is a separate entry.
      if (d.to === 'accepted') return { text: 'Accepted', note: d.reason || null };
      if (d.from === 'running' && d.to === 'in_review')
        return { text: 'Sent to review', note: d.reason || null };
      return { text: `${label(words(d.from))} → ${words(d.to)}`, note: d.reason || null };
    case 'run_queued':
      return { text: `Run queued for ${d.agentName}`, note: null };
    case 'run_started':
      return { text: `Run by ${d.agentName} started`, note: null };
    case 'run_outcome': {
      // ADR-0193: an owner's administrative closure, not an observed agent failure.
      if (d.closedBy)
        return {
          text: `Closed by ${personLabel(d.closedBy.userId, people)}, remote outcome unknown`,
          note: d.failureReason,
        };
      const o = OUTCOME[d.outcome] ?? { status: d.outcome, text: label(words(d.outcome)) };
      return {
        text: `Run by ${d.agentName} ended`,
        note: d.failureReason,
        status: [o.status, o.text],
      };
    }
    case 'pull_request_opened':
      return { text: `Pull request #${d.number} opened`, note: null };
    case 'pull_request_checks':
      return {
        text: `Checks on pull request #${d.number}`,
        note: null,
        status: [CHECK[d.status] ?? d.status, label(words(d.status))],
      };
    case 'pull_request_state': {
      // ADR-0116: what GitHub reported, apart from who caused the read (the Who column).
      const said = d.from === 'closed' && d.to === 'open' ? 'reopened' : d.to;
      const facts =
        d.to === 'merged'
          ? [
              d.mergedBy ? `Merged by ${d.mergedBy} on GitHub` : 'GitHub did not name who merged',
              d.mergeCommitSha ? `merge commit ${d.mergeCommitSha.slice(0, 12)}` : null,
            ]
          : [`At head ${d.headSha.slice(0, 12)}`];
      const how = d.via === 'approved_merge' ? 'by an approved merge request' : 'by a refresh';
      return {
        text: `Pull request #${d.number}: GitHub reported ${said}`,
        note: [...facts, `read ${how} at ${when(d.observedAt)}`].filter(Boolean).join(', '),
        ...(d.to === 'merged' ? { status: ['succeeded', 'Merged'] as [string, string] } : {}),
      };
    }
    case 'pull_request_reported': {
      // ADR-0121: a report GitHub sent, kept apart from the last refreshed state.
      const said = d.action === 'reopened' ? 'reopened' : d.merged ? 'closed (merged)' : 'closed';
      return {
        text: `Pull request #${d.number}: GitHub sent “${said}”`,
        note: [
          `Received ${when(d.receivedAt)}`,
          d.reportedAt ? `GitHub’s time ${when(d.reportedAt)}` : null,
          `last refreshed state ${d.refreshedState} (read ${when(d.refreshedAt)})`,
          d.confirmedBy
            ? `a refresh started ${when(d.confirmedBy.observedAt)} observed it`
            : 'not confirmed by a later refresh',
        ]
          .filter(Boolean)
          .join(', '),
      };
    }
    case 'design_review':
      return {
        text: `Concept “${d.conceptTitle}” ${words(d.decision)}`,
        note: null,
        ...(d.decision === 'approved'
          ? { status: ['approved', 'Approved'] as [string, string] }
          : {}),
      };
    case 'capability_decision':
      return {
        text: `${label(words(d.decision))} (${words(d.from)} → ${words(d.to)})`,
        note: d.reason || null,
      };
    // ADR-0126: the person's decision, with their reason when one was recorded.
    case 'requirement_agreed':
      return { text: `${d.key} agreed`, note: versions(d.fromVersion, d.toVersion) };
    case 'requirement_replaced':
      return {
        text: `${d.key} replaced by ${d.successor.key}`,
        note: [d.reason, versions(d.fromVersion, d.toVersion)].filter(Boolean).join(', '),
        links: [{ href: `${base}/r/${d.successor.id}`, text: `Open ${d.successor.key}` }],
      };
    case 'requirement_dropped':
      return {
        text: `${d.key} dropped; nothing replaces it`,
        note: [d.reason, versions(d.fromVersion, d.toVersion)].filter(Boolean).join(', '),
      };
    case 'requirement_tasks_carried':
      return {
        text: `${d.tasks.length === 1 ? '1 task' : `${d.tasks.length} tasks`} of ${d.predecessor.key} carried forward to ${d.successor.key}`,
        note: [
          d.tasks.map((t) => t.title).join(', '),
          `${d.predecessor.key} v${d.predecessor.version} → ${d.successor.key} v${d.successor.version}`,
        ]
          .filter(Boolean)
          .join(', '),
        links: [{ href: `${base}/r/${d.predecessor.id}`, text: `Open ${d.predecessor.key}` }],
      };
    // ADR-0131: the new task was created; acceptance stays with the task it follows.
    case 'task_followed_up':
      return {
        text: `Created on ${d.successor.key} as a follow-up of “${d.follows.title}”`,
        note: `${d.predecessor.key} was replaced by ${d.successor.key} (v${d.successor.version}); the original task keeps its runs, acceptance and evidence`,
        links: [
          { href: `${base}/task/${d.follows.id}`, text: 'Open original task' },
          { href: `${base}/r/${d.successor.id}`, text: `Open ${d.successor.key}` },
        ],
      };
    // ADR-0158: who and which version only; the question and answer stay on the draft page.
    case 'plan_review_requested':
      return {
        text: `Review requested of ${personLabel(d.askedOf, people)}`,
        note: `Asked by ${personLabel(d.askedBy, people)} on plan v${d.draftVersion}`,
      };
    case 'plan_review_returned':
      return {
        text: 'Answered and returned',
        note: `${personLabel(d.answeredBy, people)} reviewed plan v${d.reviewedVersion} (asked on v${d.askedAtVersion}) and returned it to ${personLabel(d.returnedTo, people)}`,
      };
    // ADR-0188: who handed the decision to whom; the question, answer and reason stay on the task.
    case 'task_review_asked':
      return {
        text: `Review question asked of ${personLabel(d.to, people)}`,
        note: `${personLabel(d.from, people)} asked about the task’s evidence${earlier(d.current)}`,
      };
    case 'task_review_redirected':
      return {
        text: `Review question asked of ${personLabel(d.to, people)} instead`,
        note: `${personLabel(d.from, people)} withdrew it from ${personLabel(d.previousAssignee, people)} and asked ${personLabel(d.to, people)}${earlier(d.current)}`,
      };
    case 'task_review_answered':
      return {
        text: 'Review question answered',
        note: `${personLabel(d.from, people)} answered ${personLabel(d.to, people)}${earlier(d.current)}`,
      };
    case 'task_review_returned':
      return {
        text: 'Review question returned to the reviewer',
        note: `${personLabel(d.from, people)} returned it to ${personLabel(d.to, people)} to ask someone else${earlier(d.current)}`,
      };
  }
}

function who(i: Item, people: People, agents: Map<string, string>) {
  if (i.actorType === 'human') return personLabel(i.actorId, people);
  // The sender GitHub named: provider text, not a person of this company.
  if (i.detail.kind === 'pull_request_reported')
    return i.detail.sender ? `${i.detail.sender} on GitHub` : 'GitHub (sender not named)';
  if (
    i.detail.kind === 'run_outcome' ||
    i.detail.kind === 'run_queued' ||
    i.detail.kind === 'run_started'
  ) {
    if (i.actorType === 'agent') return i.detail.agentName;
  }
  if (i.actorType === 'agent') return agents.get(i.actorId) ?? 'An AI employee';
  return 'The system';
}

/** Related entries under one heading: the task, or the brief or request they concern. */
function groups(items: Item[]) {
  const out = new Map<string, { head: Item; items: Item[] }>();
  for (const i of items) {
    const k = i.task ? `task:${i.task.id}` : `${i.subject.type}:${i.subject.id}`;
    const g = out.get(k);
    if (g) g.items.push(i);
    else out.set(k, { head: i, items: [i] });
  }
  return [...out.entries()];
}

/**
 * Company "Changes since" (ADR-0110): what teammates and AI employees changed across the
 * company's projects in a window the reader picks, grouped under the task it concerns, oldest
 * first, each entry linking to its source. Paging keeps the window the first page fixed.
 */
export default async function Changes({
  params,
  searchParams,
}: {
  params: Promise<{ tenantId: string; companyId: string }>;
  searchParams: Promise<{
    window?: string;
    since?: string;
    project?: string | string[];
    cursor?: string;
    view?: string;
    until?: string;
  }>;
}) {
  const { tenantId, companyId } = await params;
  const sp = await searchParams;
  const t = { tenantId };
  const c = encodeURIComponent(companyId);
  const preset = WINDOWS.find((w) => w.value === sp.window) ?? WINDOWS[0];
  // ADR-0140: an earlier period names both ends; the API rejects a future, inverted or
  // oversized one.
  const period =
    sp.since && ISO.test(sp.since) && sp.until && ISO.test(sp.until)
      ? { since: sp.since, until: sp.until }
      : null;
  // A session's `since` comes back in the URL so later pages read the same window.
  const since =
    period?.since ?? (sp.since && ISO.test(sp.since) && sp.cursor ? sp.since : startOf(preset.ms));
  const untilQ: Record<string, string> = period ? { until: period.until } : {};
  const chosen = [...new Set([sp.project ?? []].flat().filter((x) => UUID.test(x)))].slice(0, 50);
  // ADR-0135: only the entries this reader has not marked reviewed.
  const unreviewed = sp.view === 'unreviewed';
  const viewQ: Record<string, string> = unreviewed ? { view: 'unreviewed' } : {};
  const query = (extra: Record<string, string> = {}) => {
    const q = new URLSearchParams({ since, ...untilQ, limit: '50', ...viewQ, ...extra });
    for (const id of chosen) q.append('project', id);
    return q;
  };
  const [company, projects, agents, people, result] = await Promise.all([
    api(Company, `/v1/companies/${c}`, t).then(must),
    api(ProjectPage, `/v1/companies/${c}/projects?limit=100`, t).then(must),
    api(AgentList, `/v1/companies/${c}/agents`, t).then(must),
    loadPeople(tenantId),
    api(
      ChangesPage,
      `/v1/companies/${c}/changes?${query(sp.cursor ? { cursor: sp.cursor } : {})}`,
      t,
    ),
  ]);
  // ADR-0140: an earlier period the API refused (in the future, inverted or too long).
  const badPeriod =
    period !== null &&
    !result.ok &&
    result.status === 400 &&
    result.problem.code === 'validation_failed';
  // A stale or altered link (cursor from another window or filter) starts the window again.
  const stale = !result.ok && result.status === 400 && result.problem.code === 'invalid_cursor';
  const page = stale || badPeriod ? null : must(result);
  const here = `/t/${tenantId}/c/${companyId}/changes`;
  const base = `/t/${tenantId}`;
  const keep = (extra: Record<string, string>) => {
    const q = new URLSearchParams({ window: preset.value, ...viewQ, ...extra });
    for (const id of chosen) q.append('project', id);
    return `${here}?${q}#changes-h`;
  };
  const agentNames = new Map(agents.items.map((a) => [a.id, a.name]));
  const names = new Map(projects.items.map((p) => [p.id, p.name]));
  const filtered = chosen.length > 0;
  const toMark = page?.items.filter((i) => !i.reviewedAt).length ?? 0;
  // ADR-0140: the period before this window, and (in an earlier period) the one after it.
  const previous = page ? previousOf(page.window) : null;
  const restart = keep(period ? { since: period.since, until: period.until } : {});
  const next = period && page ? nextOf(page.window) : null;
  const later = !period
    ? null
    : next
      ? { href: keep(next), text: 'Next period' }
      : {
          href: `${here}?${new URLSearchParams({ window: preset.value, ...viewQ })}#changes-h`,
          text: 'Back to the latest changes',
        };

  return (
    <>
      <SectionTitle
        tenantId={tenantId}
        companyId={companyId}
        companyName={company.name}
        title="Changes since"
        lede="What people and AI employees changed across this company’s projects, oldest first and grouped by task. Each entry links to the record it was read from."
      />

      <form
        method="get"
        action={`${here}#changes-h`}
        aria-label="Choose the window and projects"
        className="mb-5 grid gap-3 border-l-2 border-border-strong py-1 pl-4"
      >
        <div className="flex flex-wrap items-end gap-3">
          <div className="field min-w-44 flex-1 sm:max-w-56">
            <label htmlFor="changes-window">Since</label>
            <select id="changes-window" name="window" defaultValue={preset.value}>
              {WINDOWS.map((w) => (
                <option key={w.value} value={w.value}>
                  {w.text}
                </option>
              ))}
            </select>
          </div>
          <div className="field min-w-44 flex-1 sm:max-w-56">
            <label htmlFor="changes-view">Show</label>
            <select id="changes-view" name="view" defaultValue={unreviewed ? 'unreviewed' : 'all'}>
              <option value="all">All changes</option>
              <option value="unreviewed">Not reviewed by me</option>
            </select>
          </div>
          <Button type="submit" variant="outline" size="lg">
            Show changes
          </Button>
          {filtered && (
            <Link
              className="self-center"
              href={`${here}?${new URLSearchParams({ window: preset.value, ...viewQ })}#changes-h`}
            >
              All projects
            </Link>
          )}
        </div>
        {projects.items.length > 1 && (
          <fieldset className="m-0 grid gap-1.5 border-0 p-0">
            <legend className="mb-1.5 p-0 text-sm font-medium">
              Projects <span className="font-normal text-muted-foreground">(none = all)</span>
            </legend>
            <div className="flex flex-wrap gap-x-5 gap-y-1.5">
              {projects.items.map((p) => (
                <label key={p.id} className="inline-flex min-h-6 items-center gap-2">
                  <input
                    type="checkbox"
                    name="project"
                    value={p.id}
                    defaultChecked={chosen.includes(p.id)}
                  />
                  {p.name}
                </label>
              ))}
            </div>
          </fieldset>
        )}
      </form>

      {badPeriod ? (
        <p className="notice" role="status">
          That period can’t be shown: it must end in the past, start before it ends and span at most
          90 days. <Link href={keep({})}>Show the {preset.text.toLowerCase()}</Link>.
        </p>
      ) : stale || !page ? (
        <p className="notice" role="status">
          That page belonged to an earlier window or filter.{' '}
          <Link href={restart}>Start this window again</Link>.
        </p>
      ) : (
        <Section
          id="changes-h"
          title={unreviewed ? 'Not reviewed by me' : 'Changes'}
          {...(sp.cursor || page.nextCursor ? {} : { count: page.items.length })}
        >
          <p className="m-0 border-b px-4 py-2 text-[13px] text-muted-foreground tabular-nums">
            {period ? 'Covers an earlier period' : `Covers the ${preset.text.toLowerCase()}`}: from{' '}
            {when(page.window.since)} to {when(page.window.until)}
            {filtered && `, ${chosen.map((id) => names.get(id) ?? 'Selected project').join(', ')}`}
            {sp.cursor && ', continued'}
            {unreviewed &&
              '. Entries you marked reviewed are hidden; anything older than this window is not shown, so read the previous period to look further back.'}
          </p>
          {page.items.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <History aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>
                  {sp.cursor
                    ? unreviewed
                      ? 'No more unreviewed changes in this window.'
                      : 'No more changes in this window.'
                    : unreviewed
                      ? 'You have reviewed every change in this window.'
                      : 'Nothing changed in this window.'}
                </EmptyTitle>
                {!sp.cursor && (
                  <EmptyDescription>
                    {unreviewed ? (
                      <>
                        Read the previous period to look further back, or{' '}
                        <Link href={`${here}?${new URLSearchParams({ window: preset.value })}`}>
                          show all changes
                        </Link>
                        .
                      </>
                    ) : (
                      `Read the previous period${filtered ? ' or choose more projects' : ''}.`
                    )}
                  </EmptyDescription>
                )}
              </EmptyHeader>
            </Empty>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-4">Change</TableHead>
                  <TableHead className="max-sm:hidden">Who</TableHead>
                  <TableHead className="pr-4 text-right max-sm:hidden">When</TableHead>
                </TableRow>
              </TableHeader>
              {groups(page.items).map(([k, g]) => {
                const h = g.head;
                const key = h.task ? null : requirementKey(h);
                const title =
                  h.task?.title ?? (key ? `${key}: ${h.subject.title}` : h.subject.title);
                const link = h.task
                  ? `${base}/task/${h.task.id}`
                  : ((h.subject.type === 'plan_draft' ? planHref(base, h, false) : href(base, h)) ??
                    `${base}/p/${h.project.id}`);
                const where = h.counterpartProject
                  ? `${h.project.name} ↔ ${h.counterpartProject.name}`
                  : h.project.name;
                return (
                  <TableBody key={k} className="border-b last:border-b-0">
                    <TableRow className="bg-muted/50 hover:bg-muted/50">
                      <TableHead
                        scope="rowgroup"
                        colSpan={3}
                        className="h-auto px-4 py-2 whitespace-normal"
                      >
                        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                          <Link
                            className="font-medium text-foreground no-underline hover:underline focus-visible:underline"
                            href={link}
                          >
                            {title}
                          </Link>
                          <span className="font-normal text-muted-foreground">
                            {h.task
                              ? ''
                              : h.subject.type === 'design_brief'
                                ? 'Design brief: '
                                : h.subject.type === 'requirement'
                                  ? 'Requirement: '
                                  : h.subject.type === 'plan_draft'
                                    ? 'Task plan: '
                                    : 'Cross-team request: '}
                            {where}
                          </span>
                          {h.task && <StatusBadge status={h.task.state} />}
                        </span>
                      </TableHead>
                    </TableRow>
                    {g.items.map((i) => {
                      const d = describe(base, i, people);
                      const to = href(base, i);
                      const by = who(i, people, agentNames);
                      return (
                        <TableRow key={`${i.source.type}:${i.source.id}`}>
                          <TableCell className="pl-4 whitespace-normal">
                            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                              {to ? <Link href={to}>{d.text}</Link> : <span>{d.text}</span>}
                              {d.status && <StatusBadge status={d.status[0]} text={d.status[1]} />}
                              {d.links?.map((l) => (
                                <Link key={l.href} href={l.href}>
                                  {l.text}
                                </Link>
                              ))}
                            </span>
                            {d.note && (
                              <span className="block max-w-[80ch] text-[13px] text-muted-foreground [overflow-wrap:anywhere]">
                                {d.note.length > 300 ? `${d.note.slice(0, 300)}…` : d.note}
                              </span>
                            )}
                            <span className="block text-[13px] text-muted-foreground tabular-nums sm:hidden">
                              {by}, <time dateTime={i.at}>{when(i.at)}</time>
                              {i.reviewedAt && ', Reviewed by you'}
                            </span>
                          </TableCell>
                          <TableCell className="text-muted-foreground whitespace-normal max-sm:hidden">
                            {by}
                          </TableCell>
                          <TableCell className="pr-4 text-right align-top text-[13px] text-muted-foreground tabular-nums max-sm:hidden">
                            <time dateTime={i.at}>{when(i.at)}</time>
                            {i.reviewedAt && <span className="block">Reviewed by you</span>}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                );
              })}
            </Table>
          )}
          {page.reviewToken && toMark > 0 && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t px-4 py-3">
              <ActionForm
                id="changes-review"
                action={markChangesReviewedAction.bind(null, tenantId, companyId)}
                submit="Mark this page reviewed"
                pending="Marking…"
                secondary
                compact
                fields={[
                  { kind: 'hidden', name: 'token', value: page.reviewToken },
                  { kind: 'hidden', name: 'since', value: since },
                  { kind: 'hidden', name: 'until', value: period?.until ?? '' },
                  { kind: 'hidden', name: 'projects', value: chosen.join(',') },
                ]}
              />
              <span className="text-[13px] text-muted-foreground">
                Marks the {toMark === 1 ? 'entry' : `${toMark} entries`} shown here for you only;
                teammates keep their own.
              </span>
            </div>
          )}
          <p className="m-0 flex flex-wrap gap-x-4 gap-y-1 border-t px-4 py-2">
            {page.nextCursor && (
              <Link href={keep({ since: page.window.since, ...untilQ, cursor: page.nextCursor })}>
                Later changes
              </Link>
            )}
            {sp.cursor && <Link href={restart}>Start this window again</Link>}
            {previous && (
              <Link href={keep(previous)}>
                Previous period
                <span className="text-muted-foreground">
                  {' '}
                  ({when(previous.since)} to {when(previous.until)})
                </span>
              </Link>
            )}
            {later && <Link href={later.href}>{later.text}</Link>}
          </p>
        </Section>
      )}
    </>
  );
}
