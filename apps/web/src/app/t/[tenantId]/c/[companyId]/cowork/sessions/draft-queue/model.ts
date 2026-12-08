import type { InterjectionTarget, QueuedDraft } from '@aicos/contracts';

/**
 * Cowork 14d (ADR-0242): pure helpers of the draft queue pane (no I/O, unit tested).
 */

/** A sentence for the person for a refused queue request. */
export function failure(status: number, code: string | undefined, detail: string | undefined) {
  if (status === 404) return 'This session or draft is no longer available to you.';
  if (status === 403) return 'Your role cannot do this here. Nothing changed.';
  switch (code) {
    case 'session_interjection_unsupported':
      return 'That turn does not take interjections. Nothing was sent: queue it as an ordinary message instead.';
    case 'session_interjection_target_completed':
      return 'That turn has ended. Nothing was sent: choose another turn, or queue it as an ordinary message.';
    case 'session_interjection_target_stale':
      return 'That turn changed since you chose it. Nothing was sent: reload and choose it again.';
    case 'session_draft_not_editable':
      return 'This draft was already sent, or its delivery is not settled yet. Nothing changed.';
    case 'session_draft_queue_full':
      return 'Your queue is full. Send or remove a draft first.';
    case 'session_turn_preview_stale':
      return 'What this command would do changed since you reviewed it. Nothing ran: review it again.';
    case 'idempotency_key_reuse':
      return 'This send was already used for something else. Nothing changed; add it as a new draft.';
  }
  if (status === 412)
    return 'Your queue, this draft or the session changed in another tab. Nothing changed: reload, then try again.';
  return detail ?? 'The request failed. Nothing changed; try again.';
}

/** `ids` with `id` moved by `delta` places (clamped); unchanged when it cannot move. */
export function moved(ids: readonly string[], id: string, delta: number): string[] {
  const from = ids.indexOf(id);
  if (from < 0) return [...ids];
  const to = Math.max(0, Math.min(ids.length - 1, from + delta));
  if (to === from) return [...ids];
  const next = [...ids];
  next.splice(from, 1);
  next.splice(to, 0, id);
  return next;
}

export function targetLabel(
  target: Pick<InterjectionTarget, 'state' | 'taskTitle'> & { identity: { turnId: string } },
) {
  const name = target.taskTitle
    ? `“${target.taskTitle}”`
    : `turn ${target.identity.turnId.slice(0, 8)}`;
  return `${name} (${target.state})`;
}

export type Status = { label: string; tone: 'neutral' | 'progress' | 'done' | 'attention' };

/** What a draft's state means to the person, in words (never colour alone). */
export function status(
  d: Pick<QueuedDraft, 'state' | 'deliveryMode' | 'failure' | 'command'>,
): Status {
  switch (d.state) {
    case 'queued':
      return d.failure?.code === 'session_interjection_target_completed'
        ? { label: 'Returned: its turn ended first', tone: 'attention' }
        : { label: 'Queued, not sent', tone: 'neutral' };
    case 'submitted':
      return d.deliveryMode === 'interject'
        ? { label: 'Sent, waiting for the turn to take it', tone: 'progress' }
        : d.command
          ? { label: 'Sent as a run', tone: 'done' }
          : { label: 'Sent as a message', tone: 'done' };
    case 'acknowledged':
      return { label: 'Acknowledged by the turn', tone: 'done' };
    case 'failed':
      return { label: 'Refused by the turn', tone: 'attention' };
    case 'outcome_unknown':
      return { label: 'Delivery unknown', tone: 'attention' };
  }
}

/** The recovery the person can take for a draft that did not land, or null. */
export function recovery(d: Pick<QueuedDraft, 'state' | 'failure'>): string | null {
  if (d.state === 'outcome_unknown')
    return 'Its turn took it but ended before acknowledging it, so it may or may not have been seen. It stays as it is until the turn settles it; copy the text into a new draft if you want to send it again.';
  if (d.state === 'failed')
    return `${d.failure?.detail ?? 'The turn did not take it.'} Edit it, choose another turn or queue it as an ordinary message.`;
  if (d.state === 'queued' && d.failure?.code === 'session_interjection_target_completed')
    return 'Its turn ended before it was delivered; nothing was sent. Choose another turn, or queue it as an ordinary message.';
  return null;
}

export const isEditable = (d: Pick<QueuedDraft, 'state'>) =>
  d.state === 'queued' || d.state === 'failed';

/** Whether removing it is allowed: never while in flight or uncertain. */
export const isRemovable = (d: Pick<QueuedDraft, 'state' | 'deliveryMode'>) =>
  d.state !== 'outcome_unknown' && !(d.state === 'submitted' && d.deliveryMode === 'interject');
