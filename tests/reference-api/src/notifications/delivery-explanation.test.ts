import { describe, expect, it } from 'vitest';
import { PUSH_DELIVERY_EXPLANATION, PushDeliveryState } from '@aicos/contracts';
import { deliveryState, explainDelivery, type DeliveryRow } from './delivery-explanation.js';

const row = (o: Partial<DeliveryRow>): DeliveryRow => ({
  id: '0b3458fd-f972-435a-b84a-9a83876b2bc1',
  kind: 'task_review',
  status: 'pending',
  reason: null,
  response_status: null,
  attempts: 0,
  not_before: null,
  created_at: new Date('2026-11-29T10:00:00Z'),
  finished_at: null,
  last_attempt_at: null,
  ...o,
});

describe('ADR-0142 delivery explanation', () => {
  it('maps every recorded outcome to an allowlisted state', () => {
    expect(deliveryState(row({ status: 'sent', response_status: 201, attempts: 1 }))).toBe(
      'accepted',
    );
    expect(deliveryState(row({}))).toBe('waiting');
    expect(deliveryState(row({ attempts: 1, response_status: 429, not_before: new Date() }))).toBe(
      'retry_scheduled',
    );
    expect(deliveryState(row({ status: 'failed', response_status: 503, attempts: 5 }))).toBe(
      'retries_exhausted',
    );
    expect(deliveryState(row({ status: 'failed', response_status: 400, attempts: 1 }))).toBe(
      'rejected',
    );
    expect(deliveryState(row({ status: 'failed', reason: 'ECONNRESET', attempts: 1 }))).toBe(
      'network_uncertain',
    );
    for (const [reason, state] of [
      ['not actionable by the subscriber', 'skipped_work_moved'],
      ['its episode is no longer current', 'skipped_work_moved'],
      ['superseded by the takeover alert', 'skipped_work_moved'],
      ['already alerted for this review', 'skipped_already_alerted'],
      ['kind turned off', 'skipped_kind_off'],
      ['already seen', 'skipped_already_seen'],
      ['expired before sending', 'skipped_expired'],
      ['not an active member', 'skipped_not_member'],
      ['push is not configured', 'skipped_not_configured'],
      ['something new', 'skipped'],
      ['constructor', 'skipped'],
    ] as const)
      expect(deliveryState(row({ status: 'skipped', reason }))).toBe(state);
  });

  it('every state has its sentence; no reason text leaves the server', () => {
    for (const s of PushDeliveryState.options) expect(PUSH_DELIVERY_EXPLANATION[s]).toBeTruthy();
    const e = explainDelivery(
      row({
        status: 'failed',
        reason: 'connect ECONNREFUSED 10.0.0.1:443 https://push.example/secret',
        attempts: 1,
        last_attempt_at: new Date('2026-11-29T10:00:01Z'),
        finished_at: new Date('2026-11-29T10:00:02Z'),
      }),
    );
    expect(JSON.stringify(e)).not.toMatch(/ECONNREFUSED|push\.example|10\.0\.0\.1/);
    expect(e).toMatchObject({
      state: 'network_uncertain',
      attemptedAt: '2026-11-29T10:00:01.000Z',
      nextRetryAt: null,
      httpStatus: null,
    });
  });

  it('a scheduled retry carries its time; a finished one does not', () => {
    const at = new Date('2026-11-29T10:02:00Z');
    expect(
      explainDelivery(row({ attempts: 1, response_status: 429, not_before: at })).nextRetryAt,
    ).toBe(at.toISOString());
    expect(
      explainDelivery(
        row({ status: 'sent', attempts: 2, response_status: 201, not_before: at, finished_at: at }),
      ).nextRetryAt,
    ).toBeNull();
  });

  it('a paused skip (ADR-0193) is its own state, never a failed send', () => {
    const e = explainDelivery(row({ status: 'skipped', reason: 'device paused' }));
    expect(e).toMatchObject({ state: 'skipped_device_paused', attempts: 0, httpStatus: null });
    expect(e.explanation).toMatch(/paused/);
  });
});
