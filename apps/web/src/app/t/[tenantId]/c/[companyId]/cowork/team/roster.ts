import type { CoworkRosterEntry } from '@aicos/contracts';
import type { Status } from '@/components/map/layout';

/**
 * Cowork roster wording (DECISIONS.md §4 "02"). Pure, so the three facts a founder reads for one
 * employee — working now, waiting for a person, eligible to start — are unit-tested. `null` is an
 * employee whose status could not be read: it is never shown as idle.
 */
export type RosterEntry = CoworkRosterEntry | null;

const n = (count: number, one: string, many = `${one}s`) =>
  `${count.toLocaleString('en')} ${count === 1 ? one : many}`;

export const UNAVAILABLE: Status = { tone: 'none', word: 'Status unavailable' };

/** The one-word status on a roster row. Work in flight outranks a pause, which outranks idling. */
export function rosterStatus(e: RosterEntry): Status {
  if (!e) return UNAVAILABLE;
  if (e.queued + e.running > 0) return { tone: 'none', word: 'Working' };
  if (e.waiting > 0) return { tone: 'wait', word: 'Waiting for review' };
  if (e.eligibility.state === 'eligible') return { tone: 'idle', word: 'Idle' };
  if (e.eligibility.reason === 'paused') return { tone: 'idle', word: 'Paused' };
  if (e.eligibility.reason === 'retired') return { tone: 'idle', word: 'Retired' };
  return { tone: 'fail', word: "Can't run" };
}

/** Roster groups, in display order. */
export const GROUPS = [
  'Working now',
  'Waiting for a person',
  'Can start work',
  "Can't start work",
  'Status unavailable',
] as const;
export type RosterGroup = (typeof GROUPS)[number];

export function rosterGroup(e: RosterEntry): RosterGroup {
  if (!e) return 'Status unavailable';
  if (e.queued + e.running > 0) return 'Working now';
  if (e.waiting > 0) return 'Waiting for a person';
  return e.eligibility.state === 'eligible' ? 'Can start work' : "Can't start work";
}

export interface RosterFacts {
  working: string;
  waiting: string;
  eligible: string;
}

/** The three facts, each stated on its own; none is inferred from another. */
export function rosterFacts(e: RosterEntry, projectName?: string): RosterFacts {
  if (!e)
    return {
      working: 'Status unavailable',
      waiting: 'Status unavailable',
      eligible: 'Status unavailable',
    };
  const live = e.queued + e.running;
  const working =
    live === 0
      ? 'Not working now'
      : e.queued === 0
        ? `${n(e.running, 'run')} in progress`
        : e.running === 0
          ? `${n(e.queued, 'run')} queued`
          : `${e.running.toLocaleString('en')} running, ${e.queued.toLocaleString('en')} queued`;
  const waiting =
    e.waiting === 0
      ? 'Nothing waits for a person'
      : `${n(e.waiting, 'result')} ${e.waiting === 1 ? 'waits' : 'wait'} for review`;
  const where = e.eligibility.scope === 'project' && projectName ? ` in ${projectName}` : '';
  const eligible =
    e.eligibility.state === 'eligible' ? `Can start new work${where}` : e.eligibility.detail;
  return { working, waiting, eligible };
}

/** One short line under the employee's name on a roster row. */
export function rosterLine(e: RosterEntry): string {
  if (!e) return 'Status unavailable';
  const parts = [e.roleTitle];
  if (e.queued + e.running > 0) parts.push(rosterFacts(e).working);
  if (e.waiting > 0) parts.push(rosterFacts(e).waiting);
  if (e.eligibility.state === 'ineligible') {
    // "Paused" already says it; a paused employee still working says it here.
    const why = reasonShort(e.eligibility.reason);
    if (rosterStatus(e).word.toLowerCase() !== why) parts.push(why);
  }
  return parts.join(' · ');
}

const REASON: Record<string, string> = {
  paused: 'paused',
  retired: 'retired',
  pools_disabled: 'worker pools disabled',
  pool_revoked: 'worker pool revoked',
  pool_offline: 'worker pool offline',
  pool_outdated: 'worker pool outdated',
  model_not_allowed: 'model not allowed',
  spend_limit_used_up: 'monthly limit used up',
};
export const reasonShort = (r: string) => REASON[r] ?? r.replace(/_/g, ' ');

/** Any run in flight: the page re-reads while work moves. */
export const anyLive = (items: RosterEntry[]) =>
  items.some((e) => e !== null && e.queued + e.running > 0);

/** The Cowork landing's composer, with this employee carried as the planner (04 revalidates). */
export const planHref = (tenantId: string, companyId: string, agentId: string) =>
  `/t/${tenantId}/c/${companyId}/cowork?planner=${encodeURIComponent(agentId)}`;

export const teamHref = (
  tenantId: string,
  companyId: string,
  q: { agent?: string | undefined; project?: string | undefined; cursor?: string | undefined } = {},
) => {
  const s = new URLSearchParams();
  if (q.project) s.set('project', q.project);
  if (q.cursor) s.set('cursor', q.cursor);
  if (q.agent) s.set('agent', q.agent);
  const qs = s.toString();
  return `/t/${tenantId}/c/${companyId}/cowork/team${qs ? `?${qs}` : ''}`;
};
