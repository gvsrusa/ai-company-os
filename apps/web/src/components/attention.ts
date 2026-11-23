import type { z } from 'zod';
import type { ProjectDashboard } from '@aicos/contracts';
import { ago, elapsed } from './time';

type Dashboard = z.infer<typeof ProjectDashboard>;

/** One row of "Needs your attention" (docs/design/project-workspace.md §2). */
export interface AttentionItem {
  key: string;
  href: string;
  kind: string;
  title: string;
  owner: string;
  status: string;
  action: string;
  mine: boolean;
  since: string;
}

const words = (s: string) => s.replace(/_/g, ' ');

/**
 * Only what the signed-in person can act on. Reviews are offered to the named reviewer, or to any
 * member who may review when nobody is named — but never to the person who created the work:
 * nobody is shown a review of their own task or brief (separation of duties, WORK-002/DES-004).
 */
export function attentionItems({
  dash,
  me,
  canAct,
  projectId,
  base,
  now = Date.now(),
}: {
  dash: Dashboard;
  me: string;
  /** False for read-only roles (auditor): nothing is actionable. */
  canAct: boolean;
  projectId: string;
  /** `/t/<tenantId>` */
  base: string;
  now?: number;
}): AttentionItem[] {
  if (!canAct) return [];
  const items: AttentionItem[] = [];
  for (const r of dash.pendingReviews) {
    if (r.createdBy === me) continue;
    if (r.reviewerUserId !== null && r.reviewerUserId !== me) continue;
    items.push({
      key: `review-${r.id}`,
      href: `${base}/${r.kind === 'task' ? 'task' : 'design'}/${r.id}`,
      kind: 'Review',
      title: r.title,
      owner: r.reviewerUserId ? 'you (named reviewer)' : 'any reviewer',
      status: `${r.kind === 'task' ? 'in review' : 'concepts waiting'} for ${elapsed(r.since, now)}`,
      action: r.kind === 'task' ? 'Review task' : 'Review designs',
      mine: r.reviewerUserId === me,
      since: r.since,
    });
  }
  for (const b of dash.blockers) {
    const r = b.reasons.find((x) =>
      x.owner.type === 'user' ? x.owner.userId === me : x.owner.projectId === projectId,
    );
    if (!r) continue;
    const mine = r.owner.type === 'user';
    const common = {
      key: `blocker-${b.task.id}`,
      href: `${base}/task/${b.task.id}`,
      title: b.task.title,
      owner: mine ? 'you' : 'this team',
      action: 'Open task',
      mine,
    };
    if (r.kind === 'failed_run') {
      const at = r.run?.endedAt;
      const why = r.run?.failureReason;
      items.push({
        ...common,
        kind: 'Failed run',
        status: `failed${at ? ` ${ago(at, now)}` : ''}${why ? ` · ${why}` : ''}`,
        since: at ?? '',
      });
    } else if (r.kind === 'manual') {
      items.push({
        ...common,
        kind: 'Blocked',
        status: `blocked ${ago(r.since, now)} · ${r.reason}`,
        since: r.since,
      });
    } else if (r.kind === 'dependency') {
      items.push({
        ...common,
        kind: 'Waiting on a task',
        status: `waiting on “${r.task.title}” (${words(r.task.state)})`,
        since: '',
      });
    } else {
      items.push({
        ...common,
        kind: 'Waiting on a request',
        status: `waiting on “${r.request.title}” (${words(r.request.state)})`,
        since: '',
      });
    }
  }
  for (const c of dash.capabilityRequests.asProvider) {
    items.push({
      key: `request-${c.id}`,
      href: `${base}/cr/${c.id}`,
      kind: `Request from ${c.counterpartProjectName}`,
      title: c.title,
      owner: 'this team',
      status: words(c.state),
      action: 'Open request',
      mine: false,
      since: c.updatedAt,
    });
  }
  // Yours first, then the team's; oldest waiting first within each.
  return items.sort((a, b) => Number(b.mine) - Number(a.mine) || a.since.localeCompare(b.since));
}
