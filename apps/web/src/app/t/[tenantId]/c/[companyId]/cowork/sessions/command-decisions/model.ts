import type {
  CommandStopStatus,
  DecisionStatus,
  TurnCommandInstance,
  TurnDecisions,
  TurnInvocation,
  TurnQuestion,
} from '@aicos/contracts';

/** Cowork 14e: wording and ordering for the turn's decision cards. Pure, unit-tested. */

export type DecisionCard =
  | { kind: 'question'; anchor: number | null; item: TurnQuestion }
  | { kind: 'invocation'; anchor: number | null; item: TurnInvocation }
  | { kind: 'command'; anchor: number | null; item: TurnCommandInstance };

/** All cards in stream order (by the anchor event; unanchored last, then by time). */
export function cards(d: TurnDecisions): DecisionCard[] {
  const all: (DecisionCard & { at: string })[] = [
    ...d.questions.map((item) => ({
      kind: 'question' as const,
      anchor: item.anchorSequence,
      item,
      at: item.createdAt,
    })),
    ...d.invocations.map((item) => ({
      kind: 'invocation' as const,
      anchor: item.anchorSequence,
      item,
      at: item.createdAt,
    })),
    ...d.commands.map((item) => ({
      kind: 'command' as const,
      anchor: item.anchorSequence,
      item,
      at: item.startedAt,
    })),
  ];
  return all
    .sort(
      (a, b) =>
        (a.anchor ?? Number.MAX_SAFE_INTEGER) - (b.anchor ?? Number.MAX_SAFE_INTEGER) ||
        a.at.localeCompare(b.at),
    )
    .map(({ at: _at, ...c }) => c as DecisionCard);
}

export const STATUS_SAY: Record<DecisionStatus, string> = {
  pending: 'Waiting for a decision',
  answered: 'Answered',
  declined: 'Declined',
  allowed: 'Allowed',
  denied: 'Denied',
  expired: 'Expired without a decision',
  closed: 'Closed: the turn ended without a decision',
};

/** The stop state in words. "Stopped" only on the run's own termination receipt. */
export const STOP_SAY: Record<CommandStopStatus, string> = {
  none: '',
  unsupported: 'This backend does not offer a stop for this command.',
  requested: 'Stop requested. Waiting for the backend to confirm.',
  acknowledged: 'The backend acknowledged the stop and is ending the command.',
  terminated: 'Stopped: the backend confirmed this command was terminated.',
  already_terminal: 'The command had already ended when the stop arrived.',
  unknown: 'The backend could not confirm whether the command stopped.',
};

export function commandSay(c: TurnCommandInstance): string {
  if (c.state === 'running') return 'Running';
  const exit = c.receipts.find((r) => r.kind === 'exited');
  if (c.ending === 'exited')
    return exit?.exitCode == null ? 'Exited' : `Exited with code ${exit.exitCode}`;
  if (c.ending === 'terminated') return 'Stopped';
  return 'Ended';
}

/** What a refusal means for the person, by stable code. */
export function refusalSay(code: string | null, fallback: string): string {
  switch (code) {
    case 'session_decision_resolved':
      return 'Someone decided this first. The card now shows their decision.';
    case 'session_decision_expired':
      return 'This request expired or its turn ended. Nothing was decided.';
    case 'session_decision_stale':
      return 'This request changed since it was shown. Review the refreshed card before deciding.';
    case 'session_decision_authority_required':
      return 'Only the person who started this turn, or the session owner or a manager, can decide.';
    case 'session_command_stop_unsupported':
      return 'This backend does not offer a stop for this command.';
    case 'session_command_terminal':
      return 'This command already ended. There is nothing to stop.';
    case 'session_command_stop_requested':
      return 'A stop was already requested. Its receipt appears here when the backend answers.';
    case 'session_command_generation_changed':
      return 'This command identity now names a newer command. Review the refreshed list.';
    case 'idempotency_key_reuse':
      return 'This attempt was already used for something else. Try again.';
    default:
      return fallback;
  }
}

/** Codes after which the shown card is out of date and should be refreshed. */
export function refreshAfter(code: string | null): boolean {
  return (
    code === 'session_decision_resolved' ||
    code === 'session_decision_expired' ||
    code === 'session_decision_stale' ||
    code === 'session_command_terminal' ||
    code === 'session_command_stop_requested' ||
    code === 'session_command_generation_changed'
  );
}

/** Whether a choice selection is acceptable for the question (mirrors the API). */
export function selectionValid(q: TurnQuestion, ids: string[]): boolean {
  if (q.mode === 'text') return false;
  const min = q.minSelections ?? 1;
  const max = q.maxSelections ?? 1;
  const known = new Set(q.options.map((o) => o.id));
  return (
    new Set(ids).size === ids.length &&
    ids.every((i) => known.has(i)) &&
    ids.length >= min &&
    ids.length <= max
  );
}

export function textValid(q: TurnQuestion, text: string): boolean {
  const t = text.trim();
  return q.mode === 'text' && t.length >= 1 && t.length <= (q.maxLength ?? 0);
}

/** The answer as it was recorded, for display. */
export function answerSay(q: TurnQuestion): string | null {
  const a = q.response?.answer;
  if (!a) return null;
  if (a.text !== undefined) return a.text;
  const labels = new Map(q.options.map((o) => [o.id, o.label]));
  return (a.optionIds ?? []).map((i) => labels.get(i) ?? i).join(', ');
}
