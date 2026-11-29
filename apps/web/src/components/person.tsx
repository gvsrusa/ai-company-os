import type { z } from 'zod';
import type { Me, Member } from '@aicos/contracts';
import type { FieldSpec } from './action-form';

/** The caller plus the tenant's member directory (names come from the API, ADR-0020). */
export interface People {
  me: Pick<z.infer<typeof Me>, 'id' | 'displayName'>;
  members: z.infer<typeof Member>[];
}

/** A person by name; someone no longer in the tenant shows a short id. */
export const personLabel = (id: string, people: People) => {
  if (id === people.me.id) return `you (${people.me.displayName})`;
  const m = people.members.find((x) => x.userId === id);
  if (!m) return `former member ${id.slice(0, 8)}`;
  return m.state === 'active' ? m.displayName : `${m.displayName} (${m.state})`;
};

/**
 * A select of the tenant's active members. `excludeSelf` hides the caller where naming yourself
 * is not allowed (a member cannot review their own work); the API enforces the rule regardless.
 */
export function personFields(
  name: string,
  label: string,
  people: People,
  current: string | null,
  opts: {
    noneLabel?: string;
    excludeSelf?: boolean;
    /** Only these people (e.g. who may review work, as the API lists them, ADR-0094). */
    only?: readonly string[];
  } = {},
): FieldSpec[] {
  const active = people.members.filter(
    (m) =>
      m.state === 'active' &&
      !(opts.excludeSelf && m.userId === people.me.id) &&
      (!opts.only || opts.only.includes(m.userId)),
  );
  const options = [
    ...(opts.noneLabel ? [{ value: '', label: opts.noneLabel }] : []),
    ...active.map((m) => ({
      value: m.userId,
      label: `${m.userId === people.me.id ? `Me (${m.displayName})` : m.displayName}, ${m.role}`,
    })),
    // Keep the current value selectable even if that person is no longer an active member.
    ...(current && !active.some((m) => m.userId === current)
      ? [{ value: current, label: `Current: ${personLabel(current, people)}` }]
      : []),
  ];
  return [
    { kind: 'select', name, label, options, defaultValue: current ?? options[0]?.value ?? '' },
  ];
}
