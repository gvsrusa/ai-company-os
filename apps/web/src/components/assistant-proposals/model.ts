import type { AssistantProposal, AssistantProposalChange } from '@aicos/contracts';

/**
 * Cowork 05c (ADR-0240): pure helpers for reviewing a contextual proposal. No I/O.
 */
export const FIELD_LABELS: Record<string, string> = {
  avatar: 'Avatar',
  emoji: 'Emoji',
  suggestions: 'Prompt suggestions',
  model: 'Model',
  reasoning: 'Thought level',
};

const AVATARS: Record<string, string> = {
  initials: 'Initials',
  chip: 'Chip',
  spark: 'Spark',
  eye: 'Eye',
};
const REASONING: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High' };

type Choice = { mode: 'fixed'; value: string } | { mode: 'lastUsed' };
const choice = (c: Choice, labels?: Record<string, string>) =>
  c.mode === 'lastUsed' ? 'What I used last' : `Always ${labels?.[c.value] ?? c.value}`;

/** One side of a change as display text (or lines, for suggestions). */
export function sideText(change: AssistantProposalChange, side: 'before' | 'after'): string[] {
  switch (change.field) {
    case 'avatar':
      return [AVATARS[change[side]] ?? change[side]];
    case 'emoji':
      return [change[side] ?? 'No emoji (the avatar is used)'];
    case 'suggestions':
      return change[side].length ? change[side] : ['No suggestions'];
    case 'model':
      return [choice(change[side])];
    case 'reasoning':
      return [choice(change[side], REASONING)];
  }
}

/** The id of the editor field a proposal opened from, so focus can return to it. */
export function fieldAnchor(field: string) {
  if (field === 'suggestions') return 'settings-suggestion-0';
  if (field === 'model' || field === 'reasoning') return `defaults-${field}`;
  return `settings-${field}`;
}

/** Who can apply, in a sentence. */
export function appliersText(p: AssistantProposal) {
  return p.review.appliers === 'owner'
    ? 'Only you can apply this: it changes your own defaults.'
    : 'An owner or admin applies this; it changes what everyone in the company sees.';
}

/** The proposal's state as a short label and whether it still can be applied. */
export function stateText(p: AssistantProposal) {
  if (p.status === 'applied') return `Applied (now revision ${p.disposition?.appliedRevision})`;
  if (p.status === 'rejected') return 'Rejected';
  if (p.status === 'superseded') return 'Replaced by a refreshed proposal';
  if (p.expired) return 'Expired before it was applied';
  if (p.review.stale) return 'Out of date: the record changed after this was proposed';
  return 'Waiting for review';
}

/** The writer body that applies exactly a settings proposal. */
export function settingsBody(p: AssistantProposal) {
  return Object.fromEntries(p.changes.map((c) => [c.field, c.after]));
}
