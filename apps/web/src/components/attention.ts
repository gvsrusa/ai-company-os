import type { z } from 'zod';
import { queueLinkPath, type ProjectDashboard, type WorkQueueItem } from '@aicos/contracts';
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
  { value: 'authorization_expired', label: 'Expired authorizations' },
  { value: 'rework_requested', label: 'Requested rework' },
  { value: 'capability_question', label: 'Provider questions' },
  { value: 'capability_question_stranded', label: 'Provider questions to recover' },
  { value: 'verification_due', label: 'Production checks' },
  { value: 'migration_ready', label: 'Migrations to close' },
  { value: 'staging_invalidated', label: 'Staging evidence changed' },
  { value: 'plan_ready', label: 'Plans ready' },
  { value: 'plan_failed', label: 'Plans that failed' },
  { value: 'reviewer_unavailable', label: 'Reviews to reassign' },
  { value: 'run_outcome_unknown', label: 'Run outcomes unknown' },
  { value: 'tracker_conflict', label: 'Issue sync conflicts' },
  { value: 'review_question', label: 'Review questions' },
  { value: 'knowledge_correction', label: 'Knowledge corrections' },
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
  authorization_expired: 'Authorization expired',
  rework_requested: 'Requested rework',
  capability_question: 'Provider question',
  capability_question_stranded: 'Provider question needs reassignment',
  verification_due: 'Production check due',
  migration_ready: 'Migration to close',
  staging_invalidated: 'Staging evidence no longer holds',
  plan_ready: 'Plan ready',
  plan_failed: 'Plan failed',
  reviewer_unavailable: 'Reviewer unavailable',
  run_outcome_unknown: 'Run outcome unknown',
  tracker_conflict: 'Issue sync conflict',
  review_question: 'Review question',
  knowledge_correction: 'Knowledge correction to review',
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

/**
 * The page where the decision is taken (or, with `evidence`, the evidence it is about), with the
 * action's anchor. The same path a push notification for the item opens (ADR-0096).
 */
export function queueHref(tenantId: string, i: QueueItem, evidence = false): string {
  return queueLinkPath(tenantId, evidence && i.evidenceLink ? i.evidenceLink : i.link, i.record.id);
}

/**
 * ADR-0098: whose work an item that fell to owners and admins is ("Run started by Dave
 * (suspended)"), or null when the item is the caller's own. Naming them grants nothing.
 */
export function queueRoutedFrom(i: QueueItem, name: (userId: string) => string): string | null {
  const r = i.routedFrom;
  if (!r) return null;
  const as = {
    run_initiator: 'Run started by',
    task_creator: 'Task created by',
    blocker: 'Blocked by',
  };
  return `${as[r.as]} ${name(r.userId)}`;
}

/**
 * ADR-0104: what a `run_outcome_unknown` item rests on, in one line: when the outcome first became
 * unknown, the latest check and whether the run's cancellation is committed. Null otherwise.
 */
export function queueOutcomeNote(i: QueueItem, at: (iso: string) => string): string | null {
  const o = i.outcome;
  if (!o) return null;
  const since = o.unknownSince ? `Unknown since ${at(o.unknownSince)}` : 'Unknown';
  const last = o.lastCheckedAt
    ? `last checked ${at(o.lastCheckedAt)} (${o.checks} ${o.checks === 1 ? 'check' : 'checks'})`
    : `${o.checks} ${o.checks === 1 ? 'check' : 'checks'}`;
  const fence = o.fenced ? 'cancellation committed' : 'not cancelled';
  return `${since} · ${last} · ${fence}`;
}

/**
 * ADR-0158: a `tracker_conflict` item's issue reference ("acme/orders#12"), or null otherwise.
 * Read from local records; the issue's text stays on the task page, marked untrusted.
 */
export function queueTrackerRef(i: QueueItem): string | null {
  return i.tracker ? `${i.tracker.repository}#${i.tracker.issueNumber}` : null;
}

/**
 * ADR-0112: what a `rework_requested` item carries besides the reviewer's note, in one line each:
 * the evidence the reviewer cited (up to three named, then a count) and the pull request the next
 * run continues from. Empty for other items.
 */
export function queueReworkLines(i: QueueItem): string[] {
  const r = i.rework;
  if (!r) return [];
  const lines: string[] = [];
  if (r.evidence.length) {
    const named = r.evidence
      .slice(0, 3)
      .map((e) => `${e.evidenceType.replace(/_/g, ' ')} from ${e.origin}`);
    const more = r.evidence.length - named.length;
    lines.push(`Cites ${named.join(', ')}${more > 0 ? ` and ${more} more` : ''}`);
  }
  if (r.continueFrom)
    lines.push(
      `Continues from pull request #${r.continueFrom.number} at ${r.continueFrom.headSha.slice(0, 12)}`,
    );
  return lines;
}
