import type { z } from 'zod';
import type { ProjectDashboard, WorkQueueItem } from '@aicos/contracts';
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
 * Only what the signed-in person can act on. Whether a review is theirs is the server's one review
 * rule (`canReview`, ADR-0061): the named reviewer; otherwise anyone who may review except the
 * person who created the work — who is offered a task review only while nobody else could
 * review it (WORK-002). A brief is never offered to its creator (DES-004).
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
    if (!r.canReview) continue;
    items.push({
      key: `review-${r.id}`,
      href: `${base}/${r.kind === 'task' ? 'task' : 'design'}/${r.id}`,
      kind: 'Review',
      title: r.title,
      owner:
        r.reviewerUserId === me
          ? 'you (named reviewer)'
          : r.createdBy === me
            ? 'you (only reviewer)'
            : 'any reviewer',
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

// ------------------------------------------------------------------ work queue (ADR-0051)
type QueueItem = z.infer<typeof WorkQueueItem>;

/** Filter choices of the organization's "Needs attention" list. */
export const QUEUE_KINDS = [
  { value: 'approval', label: 'Approvals' },
  { value: 'task_review', label: 'Reviews' },
  { value: 'failed_run', label: 'Failed runs' },
  { value: 'blocked_task', label: 'Blocked tasks' },
  { value: 'failed_handoff', label: 'Failed handoffs' },
  { value: 'verification_due', label: 'Production checks' },
  { value: 'migration_ready', label: 'Migrations to close' },
  { value: 'staging_invalidated', label: 'Staging evidence changed' },
] as const;

const APPROVAL_KIND: Record<string, string> = {
  change_proposal: 'Contract change',
  access_grant: 'Access request',
  capability_decision: 'Capability request',
  capability_verification: 'Consumer verification',
  gated_action: 'Gated action',
};

const TASK_KIND: Record<Exclude<QueueItem['kind'], 'approval'>, string> = {
  task_review: 'Review',
  failed_run: 'Failed run',
  blocked_task: 'Blocked',
  failed_handoff: 'Failed handoff',
  verification_due: 'Production check due',
  migration_ready: 'Migration to close',
  staging_invalidated: 'Staging evidence no longer holds',
};

/** "Review", "Failed run", or the approval's own kind ("Access request"…). */
export function queueKindLabel(i: QueueItem): string {
  if (i.kind === 'approval') return APPROVAL_KIND[i.approvalKind ?? ''] ?? 'Approval';
  // A failed deciding check (ADR-0076) is a production check item that lands on recovery.
  if (i.kind === 'verification_due' && i.link.anchor === 'recovery')
    return 'Production check failed';
  return TASK_KIND[i.kind];
}

/** Who can act: the signed-in person, or anyone with at least a role. */
export function queueActorLabel(i: QueueItem): string {
  if (i.actor.type === 'you') return 'You';
  return { member: 'Any member', admin: 'Admins and owners', owner: 'Owners' }[i.actor.role];
}

/** The element id each link anchor lands on (a migration's row is named by its id). */
const ANCHOR: Record<Exclude<NonNullable<QueueItem['link']['anchor']>, 'migration'>, string> = {
  handoff: 'handoff',
  verification: 'verification-h',
  recovery: 'recovery-h',
};
const anchorId = (i: QueueItem) =>
  i.link.anchor === 'migration'
    ? `migration-${i.record.id}`
    : i.link.anchor
      ? ANCHOR[i.link.anchor]
      : null;

/** The page where the decision is taken (or, with `evidence`, the evidence it is about). */
export function queueHref(tenantId: string, i: QueueItem, evidence = false): string {
  const base = `/t/${tenantId}`;
  const link = evidence && i.evidenceLink ? i.evidenceLink : i.link;
  const { resource, id, tab, anchor } = link;
  const path =
    resource === 'task'
      ? `${base}/task/${id}`
      : resource === 'interface'
        ? `${base}/i/${id}`
        : resource === 'application'
          ? `${base}/a/${id}`
          : resource === 'approval_request'
            ? `${base}/approvals/${id}`
            : resource === 'deployment'
              ? `${base}/d/${id}`
              : `${base}/cr/${id}`;
  const at = anchor ? anchorId({ ...i, link }) : null;
  return `${tab ? `${path}?tab=${tab}` : path}${at ? `#${at}` : ''}`;
}
