import type {
  ChannelBinding,
  ChannelDeliveryAttempt,
  ChannelPairingRequest,
  ChannelProviderTest,
  ChannelReturnBlocker,
  ChannelReturnRequest,
  TelegramBot,
} from '@aicos/contracts';

/**
 * Cowork 20 (ADR-0232): what the Channels page says about a bot, a binding and its deliveries.
 * Only a provider-confirmed send reads "Delivered"; an ambiguous one says it may or may not have
 * arrived, and a fenced one that it was stopped before sending.
 */

export const COMMAND_TEXT: Record<'status' | 'draft' | 'file', string> = {
  status: '/status: where the project stands',
  draft: '/draft: prepare a plan request to review here',
  file: '/file: ask for a file, sent only after review here',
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
  file_request: 'File request received',
};

/* Cowork 20b (ADR-0232 addendum): provider tests, pairing queue and file returns. */

export const TEST_OPERATION_TEXT: Record<ChannelProviderTest['operation'], string> = {
  credential: 'Bot credentials',
  text_send: 'Text message',
  document_send: 'Document',
  image_send: 'Image',
};

/** StatusBadge status and words for one provider test; an old or stale pass is not current. */
export function testLabel(t: Pick<ChannelProviderTest, 'outcome' | 'reason' | 'current'>): {
  status: string;
  text: string;
} {
  if (t.outcome === 'passed')
    return t.current
      ? { status: 'succeeded', text: 'Passed' }
      : { status: 'pending', text: 'Passed, now expired' };
  switch (t.outcome) {
    case 'failed':
      return {
        status: 'failed',
        text:
          t.reason === 'bot_changed'
            ? 'Failed: the token answers as another bot'
            : t.reason === 'token_rejected'
              ? 'Failed: token rejected'
              : t.reason === 'recipient_blocked'
                ? 'Failed: the chat blocked the bot'
                : 'Failed: refused by Telegram',
      };
    case 'rate_limited':
      return { status: 'pending', text: 'Not run: Telegram asked to slow down' };
    case 'unknown':
      return { status: 'failed', text: 'Unknown: no answer (not resent)' };
    default:
      return {
        status: 'pending',
        text:
          t.reason === 'adapter_not_qualified'
            ? 'Not run: adapter not yet qualified'
            : t.reason === 'credential_unavailable'
              ? 'Not run: token secret unavailable'
              : 'Not run: Telegram did not answer',
      };
  }
}

export const PAIRING_STATE_TEXT: Record<ChannelPairingRequest['state'], string> = {
  pending: 'Waiting for the code',
  claimed: 'Waiting for approval',
  confirmed: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
};

export function pairingStatus(state: ChannelPairingRequest['state']): string {
  if (state === 'confirmed') return 'succeeded';
  if (state === 'claimed' || state === 'pending') return 'pending';
  return state === 'rejected' ? 'failed' : 'cancelled';
}

/** StatusBadge status and words for a file request and its delivery. */
export function returnLabel(r: Pick<ChannelReturnRequest, 'state' | 'delivery'>): {
  status: string;
  text: string;
} {
  if (r.state === 'pending') return { status: 'pending', text: 'Waiting for review' };
  if (r.state === 'expired') return { status: 'cancelled', text: 'Expired without review' };
  if (r.state === 'rejected') return { status: 'cancelled', text: 'Declined' };
  const d = r.delivery;
  switch (d?.state) {
    case 'delivered':
      return { status: 'succeeded', text: 'Delivered (confirmed by Telegram)' };
    case 'unknown':
      return { status: 'failed', text: 'Unknown: may or may not have arrived (not resent)' };
    case 'rejected':
      return { status: 'failed', text: 'Rejected by Telegram' };
    case 'fenced':
      return {
        status: 'cancelled',
        text:
          d.reason === 'binding_disconnected'
            ? 'Not sent: the chat was disconnected'
            : d.reason === 'bot_replaced'
              ? 'Not sent: the bot changed'
              : d.reason === 'person_ineligible'
                ? 'Not sent: the person no longer has access'
                : 'Not sent: the file can no longer be shared',
      };
    case 'sending':
      return { status: 'running', text: 'Sending' };
    default:
      if (d?.reason === 'rate_limited')
        return { status: 'pending', text: 'Approved, waiting: Telegram asked to slow down' };
      if (d?.reason === 'adapter_not_qualified')
        return { status: 'pending', text: 'Approved, held: adapter not yet qualified' };
      return { status: 'pending', text: 'Approved, queued' };
  }
}

export const BLOCKER_TEXT: Record<ChannelReturnBlocker, string> = {
  request_decided: 'This request was already decided.',
  request_expired: 'This request expired. Ask again from the chat with /file.',
  binding_disconnected: 'The chat that asked is no longer connected.',
  binding_changed: 'The chat connection changed since the request.',
  bot_unverified: "The company's bot is not verified.",
  provider_test_required:
    "The bot's credentials have no current passing test. An owner or admin runs it on the Channels page.",
  source_not_authorized:
    'You or the person who asked cannot share this file from this project to the chat.',
  requester_ineligible: 'The person who asked no longer has access to share company files.',
  source_digest_mismatch: "The file's stored bytes no longer match its digest.",
};

/** A file size in plain words. */
export function sizeText(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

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
