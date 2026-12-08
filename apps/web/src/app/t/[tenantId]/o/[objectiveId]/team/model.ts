import type { z } from 'zod';
import type { TeamBoard, TeamBoardTask } from '@aicos/contracts';

export type Board = z.infer<typeof TeamBoard>;
export type Assignment = z.infer<typeof TeamBoardTask>;
type Readiness = Assignment['readiness']['status'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The board's query from its URL: `draft` (the objective page's selection convention) and `task`
 * (the open assignment). Malformed values fall back to the defaults instead of reaching the API.
 */
export function boardParams(sp: { draft?: string | string[]; task?: string | string[] }) {
  const one = (v: string | string[] | undefined) =>
    typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : undefined;
  return { draft: one(sp.draft), task: one(sp.task) };
}

/**
 * The board's groups, in the order a person acts on them: work that can start, work held by a
 * rule, work nobody is chosen for, work waiting on other work, authorized work, work underway,
 * stopped work, work whose readiness is unknown, then finished work.
 */
export const GROUPS: { name: string; statuses: Readiness[] }[] = [
  { name: 'Can start', statuses: ['startable'] },
  { name: 'Held', statuses: ['held'] },
  { name: 'Nobody chosen', statuses: ['unassigned'] },
  { name: 'Waiting on other work', statuses: ['waiting'] },
  { name: 'Authorized to start', statuses: ['authorized'] },
  { name: 'Underway', statuses: ['underway'] },
  { name: 'Stopped', statuses: ['stopped'] },
  { name: 'Readiness unknown', statuses: ['unknown'] },
  { name: 'Done', statuses: ['finished'] },
];

export type BoardGroup = { name: string; items: Assignment[] };

/** Groups the assignments, keeping plan order within a group; empty groups are left out. */
export function groupBoard(tasks: Assignment[]): BoardGroup[] {
  return GROUPS.map((g) => ({
    name: g.name,
    items: tasks.filter((t) => g.statuses.includes(t.readiness.status)),
  })).filter((g) => g.items.length > 0);
}

/** Each stage is a distinct record; none of them claims the next. */
export const STAGE_TEXT: Record<Assignment['stage'], string> = {
  applied: 'Planned; no run yet',
  run_active: 'Run queued or running',
  run_ended: 'Run ended without a change to review',
  completed_unverified: 'Run completed, not yet verified',
  review_requested: 'Independent review requested',
  findings_received: 'Independent findings received; not an acceptance',
  review_stale: 'Reviewed head has moved; findings no longer current',
  accepted: 'Accepted by a person',
  cancelled: 'Cancelled',
};

const SOURCE_TEXT: Record<NonNullable<Assignment['implementer']>['source'], string> = {
  launch: 'chosen when execution was authorized',
  run: 'ran it',
  assignee: 'assigned',
};

/** "Ada (ran it)", or a plain statement that nobody was chosen. */
export function implementerText(a: Assignment): string {
  return a.implementer
    ? `${a.implementer.name} (${SOURCE_TEXT[a.implementer.source]})`
    : 'Nobody chosen';
}

/** "1 high, 2 low" or "No findings"; findings are AI findings, never an acceptance. */
export function findingsText(f: { high: number; medium: number; low: number }): string {
  const parts = (['high', 'medium', 'low'] as const)
    .filter((k) => f[k] > 0)
    .map((k) => `${f[k]} ${k}`);
  return parts.length ? parts.join(', ') : 'No findings';
}

/** The assignment's open blockers by title, for the one-line summary under a row. */
export function waitsLine(a: Assignment): string | null {
  const open = a.dependencies.filter((d) => d.status === 'blocking');
  return open.length ? `Waits for ${open.map((d) => d.title).join(', ')}` : null;
}

/** A link that selects another assignment of the same board. */
export function selectHref(base: string, draftId: string, taskId: string): string {
  return `${base}?${new URLSearchParams({ draft: draftId, task: taskId })}#assignment-${taskId}`;
}

/**
 * Where a dependency leads: the other assignment on this board when the plan created it,
 * otherwise the task's own page.
 */
export function dependencyHref(
  tenantId: string,
  base: string,
  draftId: string,
  d: Assignment['dependencies'][number],
): string {
  return d.key ? selectHref(base, draftId, d.taskId) : `/t/${tenantId}/task/${d.taskId}`;
}

/** Whether the board should re-read while something runs. */
export const anyLive = (b: Board) =>
  b.tasks.some(
    (t) =>
      t.run?.state === 'queued' ||
      t.run?.state === 'running' ||
      t.reviews.some((r) => r.state === 'queued' || r.state === 'running'),
  );

/** Cowork 15b: one run's admission on the board (ADR-0221), in words. Admission is not the start. */
export type RunAdmission = NonNullable<Board['admission']>[string];
const DISPOSITION_TEXT: Record<RunAdmission['disposition'], string> = {
  queued: 'waiting for a free execution slot',
  held: 'held',
  admitted: 'admitted',
  expired: 'expired before admission',
  settled: 'settled',
  reconciliationRequired: 'needs reconciliation',
};
const REASON_TEXT: Record<NonNullable<RunAdmission['reason']>, string> = {
  capacity: 'every shared slot is in use',
  paused: 'new runs are paused for this company',
  fleetStopped: 'all agent work is stopped on this deployment',
  budgetExhausted: 'the budget is used up',
  mandateExhausted: 'the mandate budget is used up',
  projectCap: 'the project spend cap is reached',
  parentExhausted: 'the parent budget is used up',
  deadline: 'its deadline passed',
  unknownOutcome: 'a provider charge is unresolved',
  runEnded: 'the run ended before admission',
};
export function admissionText(a: RunAdmission): string {
  const d = DISPOSITION_TEXT[a.disposition];
  return a.reason ? `${d} (${REASON_TEXT[a.reason]})` : d;
}
