import type { TurnAction, TurnEvent, TurnStreamResult } from '@aicos/contracts';

/**
 * Cowork 14c (ADR-0237): pure composer and turn-card logic, kept out of the components so it can
 * be tested without a browser.
 */

/** The `/command` being typed at the very start of the draft, if any (`"/ru"` → `"ru"`). */
export function slashQuery(draft: string): string | null {
  const m = /^\/([a-z]*)$/u.exec(draft.split('\n', 1)[0] ?? '');
  return m && !draft.includes(' ') ? (m[1] ?? '') : null;
}

/** The eligible commands that complete what is typed. Ineligible ones are never offered. */
export function slashMatches(actions: readonly TurnAction[], query: string): TurnAction[] {
  return actions.filter((a) => a.eligible && a.usage.slice(1).startsWith(query));
}

/** The `@mention` being typed just before the caret, if any (`"see @rea"` → `"rea"`). */
export function mentionQuery(draft: string, caret: number): string | null {
  const before = draft.slice(0, caret);
  const m = /(?:^|\s)@([^\s@]{0,80})$/u.exec(before);
  return m ? (m[1] ?? '') : null;
}

/** Removes the `@query` just before the caret (the picked file becomes a pin, not text). */
export function dropMention(draft: string, caret: number): { text: string; caret: number } {
  const before = draft.slice(0, caret);
  const m = /@[^\s@]{0,80}$/u.exec(before);
  if (!m) return { text: draft, caret };
  const start = before.length - m[0].length;
  return { text: draft.slice(0, start) + draft.slice(caret), caret: start };
}

/**
 * Input history (the person's own earlier messages of this session, newest first). `index` is
 * -1 while editing a fresh draft. Up goes back in time, Down forward; past the newest entry the
 * draft the person was writing comes back unchanged.
 */
export function historyStep(
  history: readonly string[],
  index: number,
  direction: 'up' | 'down',
): number {
  if (direction === 'up') return Math.min(index + 1, history.length - 1);
  return Math.max(index - 1, -1);
}

/** Integer micro-dollars as US dollars (as the rest of the app shows them). */
export const usd = (micros: number) =>
  `$${(micros / 1e6).toFixed(micros !== 0 && Math.abs(micros) < 10_000 ? 6 : 2)}`;

const TOOL_SAY: Record<string, string> = {
  requested: 'requested',
  allowed: 'allowed',
  rejected: 'refused',
  succeeded: 'finished',
  failed: 'failed',
};

/**
 * What a screen reader hears for newly arrived events: tool state changes and how the turn ended.
 * Text is never read token by token; a step's text is announced only as "new text".
 */
export function announce(events: readonly TurnEvent[], result: TurnStreamResult): string {
  const parts: string[] = [];
  let text = false;
  for (const e of events) {
    if (e.kind === 'tool') parts.push(`${e.tool} ${TOOL_SAY[e.state] ?? e.state}`);
    else if (e.kind === 'text') text = true;
    else if (e.kind === 'terminal') parts.push(`Run ${e.outcome}`);
  }
  if (text && parts.length === 0) parts.push('New text from the employee');
  if (result === 'unavailable') parts.push('This turn is no longer available to you');
  if (result === 'interrupted') parts.push('The run ended without a final event');
  return parts.join('. ');
}

export const RESULT_SAY: Record<TurnStreamResult, string> = {
  live: 'Live',
  terminal: 'Finished',
  interrupted: 'Interrupted',
  unavailable: 'Unavailable',
  cursorExpired: 'Reconnecting',
};
