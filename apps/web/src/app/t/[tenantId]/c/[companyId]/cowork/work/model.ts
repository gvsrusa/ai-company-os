import type { z } from 'zod';
import type { CoworkWorkItem, CoworkWorkPage, RunEventPlace } from '@aicos/contracts';
import { elapsed } from '../../../../../../../components/time';

export type WorkItem = z.infer<typeof CoworkWorkItem>;
export type WorkPage = z.infer<typeof CoworkWorkPage>;
type Place = z.infer<typeof RunEventPlace>;

/**
 * The inbox's groups, in the server's state order (ADR-0144): what needs a person first. Failed
 * and blocked work share "Needs you"; every other state is its own group.
 */
const GROUPS: { name: string; states: string[] }[] = [
  { name: 'Needs you', states: ['failed', 'blocked'] },
  { name: 'In review', states: ['in_review'] },
  { name: 'Running', states: ['running'] },
  { name: 'Ready', states: ['ready'] },
  { name: 'Proposed', states: ['proposed'] },
  { name: 'Accepted', states: ['accepted'] },
  { name: 'Cancelled', states: ['cancelled'] },
];

export type WorkGroup = { name: string; total: number; items: WorkItem[] };

/**
 * Groups one page under the view's headings. `total` is the server's count for the whole query
 * (every page), so a heading never claims fewer than exist; groups the view does not list are
 * left out, and a listed group with nothing in it stays (with total 0) so an empty state can say so.
 */
export function groupWork(page: WorkPage): WorkGroup[] {
  const counted = new Map(page.counts.map((c) => [c.state as string, c.count]));
  return GROUPS.filter((g) => g.states.some((s) => counted.has(s))).map((g) => ({
    name: g.name,
    total: g.states.reduce((n, s) => n + (counted.get(s) ?? 0), 0),
    items: page.items.filter((i) => g.states.includes(i.task.state)),
  }));
}

/** States where time since the entry transition is time spent waiting on someone. */
const WAITING = new Set(['in_review', 'failed', 'blocked', 'ready']);

const OUTCOME: Record<string, string> = {
  completed_unverified: 'Completed, awaiting review',
  failed: 'Run failed',
  dispatch_failed: 'Run could not start',
  cancelled: 'Run cancelled',
  budget_exhausted: 'Run ran out of budget',
};

/**
 * One quiet line under a row's title, from recorded facts only: who holds it and how long it has
 * waited. A run that has no recorded start is "queued, not started"; nothing claims a start,
 * an outcome or an acceptance that was not recorded.
 */
export function workLine(i: WorkItem, now = Date.now()): string {
  const run = i.latestRun;
  const who = run?.agent.name ?? i.assignee?.name ?? null;
  const parts: string[] = [];
  switch (i.task.state) {
    case 'running':
      if (run && (run.state === 'queued' || run.state === 'running'))
        parts.push(
          run.started
            ? `${run.agent.name} started ${elapsed(run.started.at, now)} ago`
            : `Queued for ${run.agent.name}, not started`,
        );
      break;
    case 'in_review':
      if (run?.outcome) parts.push(OUTCOME[run.outcome] ?? run.outcome.replace(/_/g, ' '));
      else if (who) parts.push(who);
      break;
    case 'failed':
      if (run?.outcome) parts.push(OUTCOME[run.outcome] ?? run.outcome.replace(/_/g, ' '));
      break;
    case 'accepted':
      if (i.entered?.actorType === 'human') parts.push('Accepted by a person');
      break;
    default:
      if (who) parts.push(who);
  }
  // How long since the recorded transition into this state (none is claimed without one).
  if (i.entered && WAITING.has(i.task.state)) parts.push(`waiting ${elapsed(i.entered.at, now)}`);
  if (i.entered && (i.task.state === 'accepted' || i.task.state === 'cancelled'))
    parts.push(`${elapsed(i.entered.at, now)} ago`);
  return parts.join(' · ');
}

/** ADR-0149: a run event, on the run page's timeline page that holds it. */
export const eventHref = (tenantId: string, runId: string, place: Place) =>
  `/t/${tenantId}/run/${runId}?after=${place.pageAfter}#event-${place.seq}`;

/** The recorded transition that put the task in its state (an acceptance, a move into review). */
export const transitionHref = (tenantId: string, taskId: string, transitionId: string) =>
  `/t/${tenantId}/task/${taskId}?tab=history#transition-${transitionId}`;

/**
 * Where a row's outcome leads: "Completed, awaiting review" opens the run that finished; an
 * acceptance opens its recorded transition. Null when no such record exists.
 */
export function outcomeLink(tenantId: string, i: WorkItem): { href: string; text: string } | null {
  if (i.task.state === 'accepted' && i.entered)
    return {
      href: transitionHref(tenantId, i.task.id, i.entered.transitionId),
      text: 'Open the acceptance',
    };
  if (i.task.state === 'in_review' && i.latestRun?.outcome === 'completed_unverified')
    return { href: `/t/${tenantId}/run/${i.latestRun.id}`, text: 'Open the finished run' };
  return null;
}
