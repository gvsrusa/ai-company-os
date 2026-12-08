import type { ChannelBinding, ChannelDeliveryAttempt, TelegramBot } from '@aicos/contracts';

/**
 * Cowork 20 (ADR-0232): what the Channels page says about a bot, a binding and its deliveries.
 * Only a provider-confirmed send reads "Delivered"; an ambiguous one says it may or may not have
 * arrived, and a fenced one that it was stopped before sending.
 */

export const COMMAND_TEXT: Record<'status' | 'draft', string> = {
  status: '/status: where the project stands',
  draft: '/draft: prepare a plan request to review here',
};

export const BOT_NOTE: Record<NonNullable<TelegramBot['verificationNote']>, string> = {
  adapter_not_qualified:
    'The Telegram adapter is not yet qualified on this deployment, so the bot was saved but not verified and nothing is sent to Telegram.',
  credential_unavailable:
    'The bot token reference could not be read from the secret store. Check the secret, then save again.',
  token_rejected: 'The bot API refused this token. Check the secret, then save again.',
  provider_unavailable: 'The bot API did not answer. Save again to retry the check.',
};

/** StatusBadge status and words for one delivery attempt. */
export function deliveryLabel(a: Pick<ChannelDeliveryAttempt, 'state' | 'reason'>): {
  status: string;
  text: string;
} {
  switch (a.state) {
    case 'delivered':
      return { status: 'succeeded', text: 'Delivered (confirmed by Telegram)' };
    case 'queued':
      return a.reason === 'rate_limited'
        ? { status: 'pending', text: 'Waiting: Telegram asked to slow down' }
        : a.reason === 'adapter_not_qualified'
          ? { status: 'pending', text: 'Held: adapter not yet qualified' }
          : { status: 'pending', text: 'Queued' };
    case 'sending':
      return { status: 'running', text: 'Sending' };
    case 'unknown':
      return { status: 'failed', text: 'Unknown: may or may not have arrived (not resent)' };
    case 'rejected':
      return {
        status: 'failed',
        text:
          a.reason === 'recipient_blocked'
            ? 'Rejected: the chat blocked the bot'
            : 'Rejected by Telegram',
      };
    case 'fenced':
      return {
        status: 'cancelled',
        text:
          a.reason === 'person_ineligible'
            ? 'Not sent: the person no longer has access'
            : 'Not sent: stopped at disconnect',
      };
  }
}

export const PURPOSE_TEXT: Record<ChannelDeliveryAttempt['purpose'], string> = {
  challenge_reply: 'Code reply',
  status: 'Status answer',
  draft: 'Draft link',
  notice: 'Notice',
};

/** One line saying what stays with Telegram after a disconnect. */
export function remainsText(b: Pick<ChannelBinding, 'deliveries'>): string {
  const n = b.deliveries.delivered;
  const parts = [
    n === 0
      ? 'No message was delivered to this chat.'
      : `${n} delivered message${n === 1 ? '' : 's'} stay in the Telegram chat; disconnecting does not remove them.`,
  ];
  if (b.deliveries.pending > 0)
    parts.push(`${b.deliveries.pending} queued message(s) will not be sent.`);
  if (b.deliveries.unknown > 0)
    parts.push(`${b.deliveries.unknown} message(s) may or may not have arrived.`);
  return parts.join(' ');
}

/** The name the chat is shown by: its handle, else its numeric id. */
export function chatName(external: ChannelBinding['external']): string {
  return external.display ?? `Telegram user ${external.userId}`;
}

/** Seconds left until `iso` (never negative). */
export function secondsLeft(iso: string, now = Date.now()): number {
  return Math.max(0, Math.floor((Date.parse(iso) - now) / 1000));
}

/** One SVG path for the dark modules, offset by a 4-module quiet zone. */
export function qrPath(cells: boolean[][], quiet = 4): string {
  const out: string[] = [];
  cells.forEach((row, r) =>
    row.forEach((dark, c) => {
      if (dark) out.push(`M${c + quiet} ${r + quiet}h1v1h-1z`);
    }),
  );
  return out.join('');
}
