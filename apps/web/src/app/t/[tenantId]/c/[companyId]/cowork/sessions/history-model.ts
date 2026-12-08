import type { SessionHistoryItem, SessionLifecycleAction } from '@aicos/contracts';

/**
 * Cowork 14b (ADR-0228 addendum): pure helpers for organizing visible conversation history, kept
 * apart from React so they are unit tested.
 */

export type Grouping = 'project' | 'date';

export interface ItemGroup {
  key: string;
  name: string;
  items: SessionHistoryItem[];
}

/** Sessions grouped by project, in the server's most-recent-first order. */
export function byProject(items: SessionHistoryItem[]): ItemGroup[] {
  const groups: ItemGroup[] = [];
  for (const it of items) {
    const key = it.session.project.id;
    const g = groups.find((x) => x.key === key);
    if (g) g.items.push(it);
    else groups.push({ key, name: it.session.project.name, items: [it] });
  }
  return groups;
}

const DAY = 86_400_000;

/** The calendar-day bucket of a timestamp relative to `now` (UTC days). */
export function dateBucket(iso: string, now: Date): string {
  const day = (t: number) => Math.floor(t / DAY);
  const diff = day(now.getTime()) - day(Date.parse(iso));
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Earlier this week';
  if (diff < 30) return 'Earlier this month';
  return 'Older';
}

/** Sessions grouped by when they were last used, newest bucket first. */
export function byDate(items: SessionHistoryItem[], now: Date): ItemGroup[] {
  const groups: ItemGroup[] = [];
  for (const it of items) {
    const name = dateBucket(it.session.lastUsedAt, now);
    const g = groups.find((x) => x.key === name);
    if (g) g.items.push(it);
    else groups.push({ key: name, name, items: [it] });
  }
  return groups;
}

/** The pinned order after pinning (appended last) or unpinning one session. */
export function togglePin(current: string[], sessionId: string, pin: boolean): string[] {
  const rest = current.filter((x) => x !== sessionId);
  return pin ? [...rest, sessionId] : rest;
}

/** The pinned order after moving one session up or down by one place. */
export function movePin(current: string[], sessionId: string, delta: -1 | 1): string[] {
  const i = current.indexOf(sessionId);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= current.length) return current;
  const out = current.filter((x) => x !== sessionId);
  out.splice(j, 0, sessionId);
  return out;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS: SessionLifecycleAction[] = ['archive', 'restore', 'delete'];

export type ReviewTarget =
  | { action: SessionLifecycleAction; groupId: string }
  | { action: SessionLifecycleAction; sessionIds: string[] };

/** What a review link asks to preview, or null when the link is malformed. */
export function reviewTarget(params: {
  action?: string;
  group?: string;
  ids?: string;
}): ReviewTarget | null {
  const action = ACTIONS.find((a) => a === params.action);
  if (!action) return null;
  if (params.group !== undefined)
    return UUID.test(params.group) && params.ids === undefined
      ? { action, groupId: params.group }
      : null;
  const ids = (params.ids ?? '').split(',').filter(Boolean);
  if (ids.length === 0 || ids.length > 100 || !ids.every((x) => UUID.test(x))) return null;
  return { action, sessionIds: [...new Set(ids)] };
}

/**
 * A "back to results" link carried through a hit: only a link to this company's session list
 * (with its search) is followed; anything else is dropped.
 */
export function safeReturn(base: string, from: string | undefined): string | null {
  if (!from) return null;
  if (from !== base && !from.startsWith(`${base}?`)) return null;
  if (from.includes('//') || from.includes('\\')) return null;
  return from;
}

const VERB: Record<SessionLifecycleAction, string> = {
  archive: 'Archive',
  restore: 'Restore',
  delete: 'Delete',
};

/** The confirm button of a reviewed set. */
export function confirmLabel(action: SessionLifecycleAction, n: number): string {
  return `${VERB[action]} ${n === 1 ? 'this session' : `these ${n} sessions`}`;
}
