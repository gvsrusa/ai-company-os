import type { DisclosureMark, SessionLineage } from '@aicos/contracts';

/**
 * Cowork 14f (ADR-0244): pure helpers of fork, @@ disclosure and lineage (no I/O, unit tested).
 */

/** A sentence for the person for a refused fork or disclosure. Nothing ever half-happens. */
export function failure(status: number, code: string | undefined, detail: string | undefined) {
  if (status === 404) return 'This conversation or message is no longer available to you.';
  switch (code) {
    case 'session_fork_review_stale':
      return 'The conversation, its references or its file pins changed since you reviewed this fork. Nothing was created: review it again.';
    case 'session_disclosure_forbidden':
      return 'Only the author of a message, or the owner or a manager of this conversation, can share it. Nothing was shared.';
    case 'session_disclosure_destination_unavailable':
      return 'That conversation is not available for sharing (it is in another project, or you cannot write there). Nothing was shared.';
    case 'session_disclosure_forwarding_refused':
      return 'This message was itself shared from another conversation; it cannot be shared again. Nothing was shared.';
    case 'session_disclosure_excerpt_mismatch':
      return 'The text to share must be copied exactly from the message. Nothing was shared.';
    case 'session_disclosure_review_stale':
      return 'The text, or who can read the destination, changed since you reviewed it. Nothing was shared: review it again.';
    case 'session_disclosure_review_expired':
      return 'This review expired. Nothing was shared: review it again.';
    case 'idempotency_key_reuse':
      return 'This confirmation was already used for something else. Nothing changed; review again.';
  }
  if (status === 403) return 'Your role cannot do this here. Nothing changed.';
  if (status === 412)
    return 'Something changed since you reviewed it. Nothing changed: review it again.';
  return detail ?? 'The request failed. Nothing changed; try again.';
}

/** One line naming where this conversation came from, or null for an ordinary one. */
export function originLine(origin: SessionLineage['origin']): string | null {
  if (!origin) return null;
  if (origin.kind === 'fork') {
    const parent = origin.parent.readable
      ? `“${origin.parent.title}”`
      : 'a conversation you can no longer read';
    const dropped =
      origin.referencesDropped > 0
        ? ` ${origin.referencesDropped} reference${origin.referencesDropped === 1 ? '' : 's'} you could not read were left out.`
        : '';
    return `Forked from ${parent} at message #${origin.parent.sequence}.${dropped}`;
  }
  const who = origin.agentName ?? 'An AI employee';
  const from = origin.originSession.readable ? ` from “${origin.originSession.title}”` : '';
  return `${who} created this conversation${from}, on its sponsor's allowance. It started no work.`;
}

/** The disclosure marks of one message, split by direction. */
export function marksFor(lineage: SessionLineage | null, messageId: string) {
  const at = (marks: DisclosureMark[]) => marks.filter((m) => m.messageId === messageId);
  return { received: lineage ? at(lineage.received) : [], sent: lineage ? at(lineage.sent) : [] };
}

/** Where a mark's other end is, in words (never an unreadable title). */
export function otherEnd(mark: DisclosureMark) {
  return mark.other?.readable && mark.other.title
    ? `“${mark.other.title}”`
    : 'a conversation you cannot read';
}
