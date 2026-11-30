import type { z } from 'zod';
import {
  PUSH_DELIVERY_EXPLANATION,
  type PushDeliveryState,
  type PushLastDelivery,
} from '@aicos/contracts';
import type { PushKind } from '@aicos/database';

type State = z.infer<typeof PushDeliveryState>;

/** A push_deliveries row as the subscriber may read it (RLS: their own subscriptions only). */
export interface DeliveryRow {
  id: string;
  kind: PushKind;
  status: 'pending' | 'sent' | 'skipped' | 'failed' | 'gone';
  reason: string | null;
  response_status: number | null;
  attempts: number;
  not_before: Date | null;
  created_at: Date;
  finished_at: Date | null;
  last_attempt_at: Date | null;
}

/**
 * The sender's recorded skip reasons (push.sender.ts) by what they mean to the subscriber. Any
 * reason not listed here is reported as a plain `skipped`: the stored text is never returned.
 */
const SKIP = new Map<string, State>(
  Object.entries({
    'kind turned off': 'skipped_kind_off',
    'expired before sending': 'skipped_expired',
    'not an active member': 'skipped_not_member',
    'push is not configured': 'skipped_not_configured',
    'not actionable by the subscriber': 'skipped_work_moved',
    'its episode is no longer current': 'skipped_work_moved',
    'a later verification episode replaced it': 'skipped_work_moved',
    'superseded by the takeover alert': 'skipped_work_moved',
    'the suspension it hands over no longer applies': 'skipped_work_moved',
    'already alerted for this episode': 'skipped_already_alerted',
    'already alerted for this review': 'skipped_already_alerted',
    // ADR-0178: the reviewer marked that answer seen before it was sent.
    'already seen': 'skipped_already_seen',
    // ADR-0193: the subscriber had paused this browser at sending time.
    'device paused': 'skipped_device_paused',
  } satisfies Record<string, State>),
);
/** The push service's explicit "try again later" answers (ADR-0109). */
const TRANSIENT = new Set([429, 503]);

/** ADR-0142: the allowlisted state of one delivery. */
export function deliveryState(
  r: Pick<DeliveryRow, 'status' | 'reason' | 'response_status' | 'attempts' | 'not_before'>,
): State {
  switch (r.status) {
    case 'sent':
      return 'accepted';
    case 'pending':
      return r.attempts > 0 && r.not_before ? 'retry_scheduled' : 'waiting';
    case 'skipped':
      return (r.reason !== null && SKIP.get(r.reason)) || 'skipped';
    case 'failed':
      if (r.response_status === null) return 'network_uncertain';
      return TRANSIENT.has(r.response_status) ? 'retries_exhausted' : 'rejected';
    case 'gone':
      // The subscription (and so this row) is deleted in the same transaction; not reachable.
      return 'rejected';
  }
}

/** ADR-0142: one delivery as its subscriber sees it; no reason text, endpoint or record. */
export function explainDelivery(r: DeliveryRow): z.infer<typeof PushLastDelivery> {
  const state = deliveryState(r);
  const status = r.response_status;
  return {
    id: r.id,
    state,
    explanation: PUSH_DELIVERY_EXPLANATION[state],
    kind: r.kind,
    plannedAt: r.created_at.toISOString(),
    attemptedAt: r.last_attempt_at?.toISOString() ?? null,
    finishedAt: r.status === 'pending' ? null : (r.finished_at?.toISOString() ?? null),
    nextRetryAt: state === 'retry_scheduled' ? (r.not_before?.toISOString() ?? null) : null,
    attempts: r.attempts,
    httpStatus: status !== null && status >= 100 && status <= 599 ? status : null,
  };
}
