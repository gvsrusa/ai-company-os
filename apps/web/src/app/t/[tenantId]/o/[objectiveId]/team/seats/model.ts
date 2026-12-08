import type { TeamSeat, TeamSeatControlKind, TeamSeatExecution } from '@aicos/contracts';

/** What a seat's run is doing, in the reader's words (ADR-0230 addendum, 17c). A lost heartbeat
 *  (dormant) is not a failure: only a run that recorded failure reads as failed. */
export const EXECUTION_TEXT: Record<TeamSeatExecution, string> = {
  idle: 'Idle · no run yet',
  working: 'Working',
  dormant: 'Dormant · no heartbeat for 10 minutes',
  succeeded: 'Run succeeded',
  stopped: 'Run stopped',
  failed: 'Run failed',
};

/** StatusBadge tones for each execution state. */
export const EXECUTION_TONE: Record<TeamSeatExecution, string> = {
  idle: 'queued',
  working: 'running',
  dormant: 'pending',
  succeeded: 'succeeded',
  stopped: 'revoked',
  failed: 'failed',
};

export const CONTROL_TEXT: Record<TeamSeatControlKind, string> = {
  wake: 'Wake',
  retry: 'Retry',
  pause: 'Pause',
  resume: 'Resume',
  reset: 'Reset',
};

export const VIEWS = ['parallel', 'single', 'board'] as const;
export type SeatView = (typeof VIEWS)[number];

/** State filter values: a seat's own state, or what its run is doing. */
export const STATE_FILTERS = ['paused', 'removed', 'idle', 'working', 'dormant', 'failed'] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SeatParams {
  draft?: string | undefined;
  view: SeatView;
  member?: string | undefined;
  state?: (typeof STATE_FILTERS)[number] | undefined;
  seat?: string | undefined;
}

/** The page URL's selection; anything malformed is dropped rather than sent to the API. */
export function seatParams(sp: Record<string, string | string[] | undefined>): SeatParams {
  const one = (k: string) => (typeof sp[k] === 'string' ? (sp[k] as string) : undefined);
  const id = (k: string) => {
    const v = one(k);
    return v && UUID.test(v) ? v : undefined;
  };
  const view = one('view');
  const state = one('state');
  const out: SeatParams = {
    view: VIEWS.includes(view as SeatView) ? (view as SeatView) : 'parallel',
  };
  const draft = id('draft');
  const member = id('member');
  const seat = id('seat');
  if (draft) out.draft = draft;
  if (member) out.member = member;
  if (seat) out.seat = seat;
  const known = STATE_FILTERS.find((f) => f === state);
  if (known) out.state = known;
  return out;
}

/** The page URL for a selection; the seat id is the selection key in every view. */
export function seatHref(base: string, p: SeatParams, over: Partial<SeatParams> = {}): string {
  const q = { ...p, ...over };
  const s = new URLSearchParams();
  for (const k of ['draft', 'view', 'member', 'state', 'seat'] as const) {
    const v = q[k];
    if (v && !(k === 'view' && v === 'parallel')) s.set(k, v);
  }
  const qs = s.toString();
  return qs ? `${base}?${qs}` : base;
}

/** Removed seats show only when asked for. */
export function filterSeats(seats: TeamSeat[], p: SeatParams): TeamSeat[] {
  return seats.filter(
    (s) =>
      (!p.member || s.employee.id === p.member) &&
      (p.state === 'removed'
        ? s.state === 'removed'
        : s.state !== 'removed' &&
          (!p.state || (p.state === 'paused' ? s.state === 'paused' : s.execution === p.state))),
  );
}

/** The board's columns: paused seats apart, the rest by what their run is doing. */
export function boardColumns(seats: TeamSeat[]): { name: string; seats: TeamSeat[] }[] {
  const cols: { name: string; test: (s: TeamSeat) => boolean }[] = [
    {
      name: 'Needs attention',
      test: (s) => s.state === 'active' && ['dormant', 'failed', 'stopped'].includes(s.execution),
    },
    { name: 'Working', test: (s) => s.state === 'active' && s.execution === 'working' },
    {
      name: 'Idle or done',
      test: (s) => s.state === 'active' && ['idle', 'succeeded'].includes(s.execution),
    },
    { name: 'Paused', test: (s) => s.state === 'paused' },
    { name: 'Removed', test: (s) => s.state === 'removed' },
  ];
  return cols.map((c) => ({ name: c.name, seats: seats.filter(c.test) }));
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** What a reset keeps, named before it is confirmed. */
export function retainedHistory(s: TeamSeat): string {
  const parts = [plural(s.history.runs, 'run')];
  if (s.history.messages !== null) parts.push(plural(s.history.messages, 'message'));
  parts.push(plural(s.history.receipts, 'control receipt'));
  return `Keeps ${parts.join(', ')} attributed to generation ${s.reasoningGeneration}; generation ${s.reasoningGeneration + 1} starts with no run, and any late work from the current run is refused.`;
}
