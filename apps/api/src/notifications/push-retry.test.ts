import { describe, expect, it } from 'vitest';
import { reviewHandoffEpisode, reviewHandoffOf } from '@aicos/database';
import { PUSH_MAX_ATTEMPTS, pushRetryAt, retryAfterMs } from './push.sender.js';

const now = Date.parse('2026-11-28T12:00:00Z');
const createdAt = new Date(now - 60_000);

describe('push retries after an explicit transient rejection (ADR-0109)', () => {
  it('reads Retry-After as delay-seconds or an HTTP-date, nothing else', () => {
    expect(retryAfterMs('120', now)).toBe(120_000);
    expect(retryAfterMs(' 0 ', now)).toBe(0);
    expect(retryAfterMs('Sat, 28 Nov 2026 12:02:00 GMT', now)).toBe(120_000);
    expect(retryAfterMs('Sat, 28 Nov 2026 11:00:00 GMT', now)).toBe(0); // already past
    for (const bad of [undefined, '', '-5', '1.5', 'soon', '2026-11-28', '9999999999'])
      expect(retryAfterMs(bad, now)).toBeNull();
  });

  it('backs off exponentially from 30 s, capped, when no Retry-After is given', () => {
    const at = (attempts: number) =>
      pushRetryAt({ attempts, createdAt: new Date(now), now })!.getTime() - now;
    expect(at(1)).toBe(30_000);
    expect(at(2)).toBe(60_000);
    expect(at(3)).toBe(120_000);
    expect(at(4)).toBe(240_000);
  });

  it('honors Retry-After, but at least one second apart', () => {
    expect(pushRetryAt({ attempts: 1, createdAt, now, retryAfter: '600' })!.getTime()).toBe(
      now + 600_000,
    );
    expect(pushRetryAt({ attempts: 1, createdAt, now, retryAfter: '0' })!.getTime()).toBe(
      now + 1_000,
    );
  });

  it('stops at the attempt cap', () => {
    expect(pushRetryAt({ attempts: PUSH_MAX_ATTEMPTS - 1, createdAt, now })).not.toBeNull();
    expect(pushRetryAt({ attempts: PUSH_MAX_ATTEMPTS, createdAt, now })).toBeNull();
  });

  it('never schedules past the freshness window that began when the delivery was planned', () => {
    // Planned 59 minutes ago: a 30 s backoff still fits, a 2 minute Retry-After does not.
    const old = new Date(now - 59 * 60_000);
    expect(pushRetryAt({ attempts: 1, createdAt: old, now })).not.toBeNull();
    expect(pushRetryAt({ attempts: 1, createdAt: old, now, retryAfter: '120' })).toBeNull();
    expect(
      pushRetryAt({ attempts: 1, createdAt, now, retryAfter: 'Sat, 28 Nov 2026 14:00:00 GMT' }),
    ).toBeNull();
  });
});

describe('review handoff episodes (ADR-0109)', () => {
  const task = '0b3458fd-f972-435a-b84a-9a83876b2bc1';
  const x = '3fe53c59-8d75-44af-802d-664608943b0b';
  it('name the review entry and the assignment version, and parse back', () => {
    const e = reviewHandoffEpisode(task, x, 7);
    expect(e).toBe(`review_handoff:task:${task}:${x}:a7`);
    expect(e.length).toBeLessThanOrEqual(200);
    expect(reviewHandoffOf(e)).toEqual({
      taskId: task,
      transitionId: x,
      assignedVersion: 7,
      taskEpisode: `task:${task}:${x}`,
    });
  });
  it('are not confused with any other episode', () => {
    for (const other of [
      `task:${task}:${x}`,
      `takeover:${x}:task:${task}:${x}`,
      `review_handoff:task:${task}:${x}:a0`,
      `review_handoff:task:${task}:${x}:7`,
      `review_handoff:task:${task}:v3:a7`,
      `review_handoff:task:${task}:${x}:a7:extra`,
    ])
      expect(reviewHandoffOf(other)).toBeNull();
  });
});
