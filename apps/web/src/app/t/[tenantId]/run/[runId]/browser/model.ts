import type { BrowserSession } from '@aicos/contracts';

type State = BrowserSession['state'];

/** ADR-0227 addendum: each session state in people's words, and the badge tone it takes. */
export const STATE_TEXT: Record<State, string> = {
  requested: 'Waiting for an isolated browser',
  active: 'Open in an isolated browser',
  stopping: 'Stopping',
  stopped: 'Stopped',
  clearing: 'Clearing data',
  cleared: 'Data cleared',
  worker_lost: 'Browser worker lost',
  isolation_failed: 'Isolation failed',
  destination_denied: 'Destination denied',
  cleanup_unconfirmed: 'Cleanup not confirmed',
};

export const STATE_TONE: Record<State, string> = {
  requested: 'requested',
  active: 'running',
  stopping: 'running',
  stopped: 'done',
  clearing: 'running',
  cleared: 'done',
  worker_lost: 'failed',
  isolation_failed: 'failed',
  destination_denied: 'rejected',
  cleanup_unconfirmed: 'blocked',
};

/** What the person can still do about a state that needs attention. */
export const STATE_HELP: Partial<Record<State, string>> = {
  requested:
    'No browser runs until an isolated worker claims this session. The citation is still available as an external link.',
  worker_lost:
    'The isolated worker stopped answering. Clear the session so its browser data is disposed of when a worker is available.',
  isolation_failed:
    'The worker could not keep the browser isolated, so it ended the session. Clear it to dispose of its data.',
  destination_denied:
    'This address is not one an isolated session may open. Use the external link if you trust it.',
  cleanup_unconfirmed:
    'The worker could not confirm that the browser data was destroyed. The data is quarantined; clear again to retry disposal.',
};

const RECEIPT: Record<BrowserSession['receipts'][number]['disposition'], string> = {
  pending: 'waiting for the worker to confirm',
  stopped: 'browser process ended',
  not_started: 'no browser had started',
  cleared: 'browser data destroyed',
  nothing_to_clear: 'no browser data existed',
  cleanup_unconfirmed: 'destruction not confirmed; data quarantined',
};

export function receiptText(r: BrowserSession['receipts'][number]): string {
  return `${r.kind === 'stop' ? 'Stop' : 'Clear data'}: ${RECEIPT[r.disposition]}`;
}

/** The control holder, as a sentence. */
export function controlText(s: BrowserSession, agentName: string | null): string {
  if (s.control.holder === 'person')
    return s.control.current
      ? 'You control this session.'
      : 'No one is navigating: the session is not open.';
  const who = agentName ?? 'The run’s employee';
  return s.control.current
    ? `${who} controls this session until the time shown, or until you take control back.`
    : `${who}’s control has ended.`;
}
