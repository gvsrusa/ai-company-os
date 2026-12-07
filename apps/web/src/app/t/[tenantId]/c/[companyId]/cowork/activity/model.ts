import type { z } from 'zod';
import type { ChangesPage } from '@aicos/contracts';
import { eventHref, transitionHref } from '../work/model';

export type Activity = z.infer<typeof ChangesPage>['items'][number];

const OUTCOME: Record<string, string> = {
  completed_unverified: 'finished; it waits for review',
  failed: 'failed',
  dispatch_failed: 'could not start',
  cancelled: 'was cancelled',
  budget_exhausted: 'ran out of budget',
};

const words = (s: string) => s.replace(/_/g, ' ');

/**
 * One activity line, as the record it was read from says it happened. A run is said to have
 * started only from its RUN_STARTED entry; a finished run is never called accepted; an acceptance
 * is the person's transition. `who` is resolved by the caller (people and AI employees).
 */
export function activityText(i: Activity): string {
  const d = i.detail;
  const task = i.task?.title ?? i.subject.title;
  switch (d.kind) {
    case 'run_queued':
      return `queued ${d.agentName} on ${task}`;
    case 'run_started':
      return `started ${task}`;
    case 'run_outcome':
      if (d.closedBy) return `closed the run on ${task}; its remote outcome is unknown`;
      return `${OUTCOME[d.outcome] ?? words(d.outcome)} on ${task}`;
    case 'task_transition':
      if (d.to === 'accepted') return `accepted ${task}`;
      if (d.to === 'in_review') return `sent ${task} to review`;
      return `moved ${task} from ${words(d.from)} to ${words(d.to)}`;
    case 'pull_request_opened':
      return `opened pull request #${d.number} for ${task}`;
    case 'pull_request_checks':
      return `recorded checks (${d.status}) on pull request #${d.number}`;
    case 'pull_request_state':
      return `observed pull request #${d.number} ${d.to}`;
    case 'pull_request_reported':
      return `reported pull request #${d.number} ${d.action}`;
    case 'design_review':
      return `${words(d.decision)} concept “${d.conceptTitle}”`;
    case 'capability_decision':
      return `${words(d.decision)} the request “${i.subject.title}”`;
    case 'requirement_agreed':
    case 'requirement_replaced':
    case 'requirement_dropped':
      return `${words(d.kind.replace('requirement_', ''))} requirement ${d.key}`;
    case 'requirement_tasks_carried':
      return `carried tasks forward to ${d.successor.key}`;
    case 'task_followed_up':
      return `created ${task} as a follow-up`;
    case 'plan_review_requested':
      return `asked for a review of the plan for ${d.objective.name}`;
    case 'plan_review_returned':
      return `answered and returned the plan for ${d.objective.name}`;
    case 'task_review_asked':
    case 'task_review_redirected':
      return `asked a review question on ${task}`;
    case 'task_review_answered':
      return `answered a review question on ${task}`;
    case 'task_review_returned':
      return `returned a review question on ${task}`;
  }
}

/**
 * The exact record an activity line opens: a run event on the timeline page that holds it
 * (`?after=` + `#event-`, including past the first page), a task transition in the task's
 * history, or the subject's own page. Null when no page shows the record.
 */
export function activityHref(tenantId: string, i: Activity): string | null {
  const base = `/t/${tenantId}`;
  const d = i.detail;
  if (d.kind === 'run_queued' || d.kind === 'run_started' || d.kind === 'run_outcome') {
    if (d.kind === 'run_outcome' && d.closedBy) return `${base}/run/${d.runId}#abandon-h`;
    return d.place ? eventHref(tenantId, d.runId, d.place) : `${base}/run/${d.runId}`;
  }
  if (d.kind === 'task_transition' && i.task)
    return transitionHref(tenantId, i.task.id, i.source.id);
  switch (i.subject.type) {
    case 'task':
      return `${base}/task/${i.subject.id}`;
    case 'agent_run':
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
      return d.kind === 'plan_review_requested' || d.kind === 'plan_review_returned'
        ? `${base}/o/${d.objective.id}?${new URLSearchParams({ draft: d.draftId })}#exchange-${d.assignmentId}`
        : null;
  }
}

/**
 * Newest first, once each: a refresh starts a new window, so pages read in different windows may
 * overlap; entries are the same record when `(source.type, source.id)` match.
 */
export function newestFirst(items: Activity[]): Activity[] {
  const seen = new Set<string>();
  const out: Activity[] = [];
  for (const i of items) {
    const k = `${i.source.type}:${i.source.id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(i);
  }
  return out.sort((a, b) =>
    a.at === b.at
      ? `${b.source.type}:${b.source.id}`.localeCompare(`${a.source.type}:${a.source.id}`)
      : b.at.localeCompare(a.at),
  );
}
