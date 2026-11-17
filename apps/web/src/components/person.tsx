import type { z } from 'zod';
import type { Me } from '@aicos/contracts';
import type { FieldSpec } from './action-form';

type Caller = Pick<z.infer<typeof Me>, 'id' | 'displayName'>;

/**
 * People are referenced by member id. The runtime cannot read other users' names (ADR-0020), so
 * only the caller is shown by name; anyone else appears as a short member id.
 */
export const personLabel = (id: string, me: Caller) =>
  id === me.id ? `you (${me.displayName})` : `member ${id.slice(0, 8)}`;

/** Select (me / current / none) plus a free member-id field; the server action prefers the id. */
export function personFields(
  name: string,
  label: string,
  me: Caller,
  current: string | null,
  opts: { noneLabel?: string } = {},
): FieldSpec[] {
  const options = [
    ...(opts.noneLabel ? [{ value: '', label: opts.noneLabel }] : []),
    { value: me.id, label: `Me (${me.displayName})` },
    ...(current && current !== me.id
      ? [{ value: current, label: `Current: member ${current.slice(0, 8)}` }]
      : []),
  ];
  return [
    { kind: 'select', name, label, options, defaultValue: current ?? options[0]?.value ?? '' },
    {
      kind: 'text',
      name: `${name}Other`,
      label: `Or another member’s user id`,
      help: 'Must be an active member of this tenant.',
      pattern: '[0-9a-fA-F-]{36}',
      maxLength: 36,
    },
  ];
}
