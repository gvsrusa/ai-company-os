import { pushDeliveryState } from '@aicos/backend-native';
import type { z } from 'zod';
import {
  PUSH_DELIVERY_EXPLANATION,
  PushDeliveryState,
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

/** ADR-0142: the allowlisted state of one delivery. */
export function deliveryState(
  r: Pick<DeliveryRow, 'status' | 'reason' | 'response_status' | 'attempts' | 'not_before'>,
): State {
  return PushDeliveryState.parse(
    pushDeliveryState(r.status, r.attempts, r.not_before !== null, r.response_status, r.reason),
  );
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
