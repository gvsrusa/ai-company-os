import {
  ASSISTANT_SUGGESTIONS_MAX,
  type AssistantSettings,
  type ResolvedChoice,
} from '@aicos/contracts';
import type { z } from 'zod';

/**
 * Cowork 05b (ADR-0222): pure helpers for the installed-assistant management page. No I/O; the
 * page reads, the actions write, and these shape what is shown and sent.
 */
export type Settings = z.infer<typeof AssistantSettings>;
type Resolved = z.infer<typeof ResolvedChoice>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `?agent=` (the open assistant), `?project=` (the defaults destination), `?duplicated=`. */
export function readQuery(sp: Record<string, string | string[] | undefined>) {
  const one = (k: string) => {
    const v = sp[k];
    return typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : undefined;
  };
  return { agent: one('agent'), project: one('project'), duplicated: one('duplicated') };
}

export function installedHref(
  tenantId: string,
  companyId: string,
  q: { agent?: string | undefined; project?: string | undefined } = {},
  hash?: string,
) {
  const p = new URLSearchParams();
  if (q.agent) p.set('agent', q.agent);
  if (q.project) p.set('project', q.project);
  const s = p.toString();
  return `/t/${tenantId}/c/${companyId}/agents/installed${s ? `?${s}` : ''}${hash ? `#${hash}` : ''}`;
}

/** Move one item by one place; out-of-range moves return the list unchanged. */
export function move<T>(list: readonly T[], i: number, by: -1 | 1): T[] {
  const j = i + by;
  if (i < 0 || i >= list.length || j < 0 || j >= list.length) return [...list];
  const next = [...list];
  next.splice(j, 0, ...next.splice(i, 1));
  return next;
}

export const AVATAR_LABELS = {
  initials: 'Initials',
  chip: 'Chip',
  spark: 'Spark',
  eye: 'Eye',
} as const;

/** Up to two initials of a name, for the `initials` avatar. */
export function initials(name: string) {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0] ?? '';
  const last = words.at(-1) ?? '';
  const letters = words.length > 1 ? [first[0] ?? '', last[0] ?? ''] : [...first].slice(0, 2);
  return letters.join('').toUpperCase();
}

export function statusLine(s: Settings) {
  if (s.status === 'paused') return 'Hidden from pickers';
  if (s.status === 'retired') return 'Retired';
  return 'Shown in pickers';
}

/** The settings form's suggestion fields: the saved ones plus one blank, up to the limit. */
export function suggestionSlots(saved: readonly string[]) {
  return saved.length < ASSISTANT_SUGGESTIONS_MAX ? [...saved, ''] : [...saved];
}

/** Non-blank suggestions in field order (`suggestion-0` …); whitespace is trimmed. */
export function readSuggestions(fd: FormData) {
  const out: string[] = [];
  for (let i = 0; i < ASSISTANT_SUGGESTIONS_MAX + 1; i++) {
    const v = fd.get(`suggestion-${i}`);
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  return out;
}

/** A slug for a duplicate that is not taken in the company. */
export function copySlug(slug: string, taken: readonly string[]) {
  const base = `${slug.slice(0, 55)}-copy`;
  if (!taken.includes(base)) return base;
  for (let n = 2; n < 100; n++) if (!taken.includes(`${base}-${n}`)) return `${base}-${n}`;
  return `${base}-${Date.now().toString(36)}`.slice(0, 63);
}

const SOURCE = {
  fixed: 'your fixed choice',
  lastUsed: 'what you used last',
  employee: 'the employee’s first allowed route',
  default: 'the default',
} as const;

/** One resolved field as a sentence, with whether it needs attention before dispatch. */
export function resolvedText(r: Resolved, label: (v: string) => string = (v) => v) {
  if (r.state === 'ready')
    return { attention: false, text: `${label(r.value)}, from ${SOURCE[r.source]}.` };
  if (r.state === 'needsReview') return { attention: true, text: r.detail };
  return { attention: false, text: `Not available. ${r.detail}` };
}

export const PERMISSION_LABELS = {
  ask: 'Ask before each tool use',
  autoReadOnly: 'Auto-approve read-only tools',
} as const;
export const REASONING_LABELS = { low: 'Low', medium: 'Medium', high: 'High' } as const;
export const label = (map: Record<string, string>) => (v: string) => map[v] ?? v;

/** Encode a `fixed`/`lastUsed` choice as one select value, and back. */
export const choiceValue = (c: { mode: 'fixed'; value: string } | { mode: 'lastUsed' }) =>
  c.mode === 'fixed' ? `fixed:${c.value}` : 'lastUsed';
export function readChoice(raw: string) {
  if (raw === 'lastUsed') return { mode: 'lastUsed' as const };
  if (raw.startsWith('fixed:')) return { mode: 'fixed' as const, value: raw.slice(6) };
  return null;
}
