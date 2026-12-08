import type { TeamMailAttachment, TeamMailMessage } from '@aicos/contracts';

/** How a message stands, in the reader's words (ADR-0230). */
export const STATUS_TEXT: Record<TeamMailMessage['status'], string> = {
  delivered: 'Delivered',
  acknowledged: 'Acknowledged',
  authority_expired: 'Sender authority ended',
  undelivered: 'Not delivered',
};

/** The status badge tone for a message: settled, waiting or ended. */
export const STATUS_TONE: Record<TeamMailMessage['status'], string> = {
  delivered: 'pending',
  acknowledged: 'done',
  authority_expired: 'expired',
  undelivered: 'expired',
};

/** Whether an attachment's bytes can be opened now. */
export const ACCESS_TEXT: Record<TeamMailAttachment['access'], string> = {
  available: 'can be opened',
  revoked: 'revoked by the sender',
  inaccessible: 'no longer available as sent',
  authority_expired: 'blocked: the sender’s authority ended',
};

const KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The mailbox URL's selection; anything malformed is dropped rather than sent to the API. */
export function mailParams(sp: Record<string, string | string[] | undefined>): {
  draft?: string;
  assignment?: string;
  before?: string;
} {
  const one = (k: string) => {
    const v = sp[k];
    return typeof v === 'string' ? v : undefined;
  };
  const draft = one('draft');
  const assignment = one('assignment');
  const before = one('before');
  const key = assignment && KEY.test(assignment) ? assignment : undefined;
  return {
    ...(draft && UUID.test(draft) ? { draft } : {}),
    ...(key ? { assignment: key } : {}),
    ...(key && before && /^[1-9]\d{0,8}$/.test(before) ? { before } : {}),
  };
}
