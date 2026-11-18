import { canTransition, type TaskState } from './tasks.js';

/**
 * External tracker sync (PRD WORK-003, INT-006; ADR-0042). Mirrored by CHECK constraints in
 * migration 0026. The platform owns acceptance; the tracker owns its issue's state. A closed
 * issue never moves a task to `accepted`: it maps to `cancelled` only where a person could
 * cancel the task, and is otherwise recorded as a conflict.
 */
export const TRACKER_PROVIDERS = ['github_issues'] as const;
export type TrackerProvider = (typeof TRACKER_PROVIDERS)[number];

export const TRACKER_CONFLICT_POLICIES = ['platform_wins', 'tracker_wins', 'manual'] as const;
export type TrackerConflictPolicy = (typeof TRACKER_CONFLICT_POLICIES)[number];

export const TRACKER_SYNC_STATUSES = ['in_sync', 'pushed', 'pulled', 'conflict', 'failed'] as const;
export type TrackerSyncStatus = (typeof TRACKER_SYNC_STATUSES)[number];

export const TRACKER_CONFLICT_REASONS = [
  /** Both sides changed since the last sync and the link's policy is `manual`. */
  'both_changed',
  /** The issue was closed while the task waits for review: only a reviewer decides. */
  'closed_in_review',
  /** The issue was closed while the task is running: a person cannot cancel it now. */
  'closed_not_cancellable',
  /** The issue was reopened, or edited, after the task was accepted or cancelled. */
  'task_closed',
] as const;
export type TrackerConflictReason = (typeof TRACKER_CONFLICT_REASONS)[number];

export const TRACKER_CONFLICT_SIDES = ['platform', 'tracker'] as const;
export type TrackerConflictSide = (typeof TRACKER_CONFLICT_SIDES)[number];

/** Labels the platform owns on an issue; any other label is the tracker's and is kept. */
export const TRACKER_LABEL_PREFIX = 'aicos:source:';
export const sourceLabel = (source: string): string => `${TRACKER_LABEL_PREFIX}${source}`;

/** Task description limit (TaskCreate): a longer issue body is cut here, never stored longer. */
export const TRACKER_MAX_DESCRIPTION = 10_000;
export const TRACKER_MAX_TITLE = 300;

export type IssueState = 'open' | 'closed';

/** Accepted and cancelled tasks are closed issues; everything else is open. */
export function issueStateFor(state: TaskState): IssueState {
  return state === 'accepted' || state === 'cancelled' ? 'closed' : 'open';
}

export interface TrackedTask {
  title: string;
  description: string;
  state: TaskState;
  source: string;
  version: number;
}

export interface TrackedIssue {
  title: string;
  body: string;
  state: IssueState;
  labels: readonly string[];
  /** ISO timestamp of the issue's last change on the tracker. */
  updatedAt: string;
}

export interface SyncMarks {
  /** Task version at the last sync; null before the first one. */
  localVersionSynced: number | null;
  /** The issue's updated_at at the last sync; null before the first one. */
  externalUpdatedAt: string | null;
  policy: TrackerConflictPolicy;
}

export interface IssueProjection {
  title: string;
  body: string;
  state: IssueState;
  /** `completed` for accepted work, `not_planned` for cancelled work. */
  stateReason: 'completed' | 'not_planned' | null;
  labels: string[];
}

export interface TaskProjection {
  title?: string;
  description?: string;
  /** Cancel the task (the issue was closed and a person could cancel it). */
  cancel: boolean;
}

export type SyncDecision =
  | { kind: 'in_sync' }
  | { kind: 'push'; issue: IssueProjection }
  | { kind: 'pull'; task: TaskProjection }
  | { kind: 'conflict'; reason: TrackerConflictReason };

/** What the issue becomes when the platform's side is written to it. */
export function projectToIssue(task: TrackedTask, issue: Pick<TrackedIssue, 'labels'>) {
  const state = issueStateFor(task.state);
  return {
    title: task.title,
    body: task.description,
    state,
    stateReason:
      task.state === 'accepted' ? 'completed' : task.state === 'cancelled' ? 'not_planned' : null,
    labels: [
      ...issue.labels.filter((l) => !l.startsWith(TRACKER_LABEL_PREFIX)),
      sourceLabel(task.source),
    ],
  } satisfies IssueProjection;
}

/**
 * What the task becomes when the tracker's side is applied, or the conflict that prevents it.
 * The issue's labels never change the task's source (provenance is set when the task is created).
 */
export function projectToTask(
  task: TrackedTask,
  issue: TrackedIssue,
):
  | { kind: 'pull'; task: TaskProjection }
  | { kind: 'in_sync' }
  | { kind: 'conflict'; reason: TrackerConflictReason } {
  const title = issue.title.trim().slice(0, TRACKER_MAX_TITLE);
  const description = issue.body.slice(0, TRACKER_MAX_DESCRIPTION);
  const out: TaskProjection = { cancel: false };
  if (title && title !== task.title) out.title = title;
  if (description !== task.description) out.description = description;
  const closedTask = task.state === 'accepted' || task.state === 'cancelled';
  if (closedTask) {
    // The platform owns acceptance and cancellation: a reopened or edited issue cannot reopen
    // or rewrite closed work.
    if (issue.state === 'open' || out.title !== undefined || out.description !== undefined)
      return { kind: 'conflict', reason: 'task_closed' };
    return { kind: 'in_sync' };
  }
  if (issue.state === 'closed') {
    if (task.state === 'in_review') return { kind: 'conflict', reason: 'closed_in_review' };
    if (!canTransition(task.state, 'cancelled', 'human'))
      return { kind: 'conflict', reason: 'closed_not_cancellable' };
    out.cancel = true;
  }
  if (!out.cancel && out.title === undefined && out.description === undefined)
    return { kind: 'in_sync' };
  return { kind: 'pull', task: out };
}

/**
 * Decides one sync of a task with its issue. A side changed when the task's version moved past
 * the last synced version, or the issue's updated_at moved past the last seen one. Only one side
 * changed: it is copied to the other. Both changed: the link's policy decides (`manual` records
 * a conflict and changes nothing).
 */
export function decideSync(task: TrackedTask, issue: TrackedIssue, marks: SyncMarks): SyncDecision {
  const localChanged = marks.localVersionSynced === null || task.version > marks.localVersionSynced;
  const externalChanged =
    marks.externalUpdatedAt === null ||
    Date.parse(issue.updatedAt) > Date.parse(marks.externalUpdatedAt);
  if (!localChanged && !externalChanged) return { kind: 'in_sync' };
  if (localChanged && externalChanged) {
    // Both moved, but to the same mapped content (e.g. the same edit on both sides, or a change
    // in what is not mapped): nothing to reconcile.
    if (projectToTask(task, issue).kind === 'in_sync') return { kind: 'in_sync' };
    if (marks.policy === 'manual') return { kind: 'conflict', reason: 'both_changed' };
    if (marks.policy === 'platform_wins')
      return { kind: 'push', issue: projectToIssue(task, issue) };
    return projectToTask(task, issue);
  }
  if (localChanged) return { kind: 'push', issue: projectToIssue(task, issue) };
  return projectToTask(task, issue);
}
