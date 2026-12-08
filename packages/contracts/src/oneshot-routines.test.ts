import { describe, expect, it } from 'vitest';
import {
  OneShotRoutineApproval,
  OneShotRoutineTerms,
  RoutineDisposition,
  RoutineLocalTime,
  RoutineTimeZone,
} from './index.js';

const id = () => crypto.randomUUID();
const terms = (over: Record<string, unknown> = {}) =>
  OneShotRoutineTerms.safeParse({
    projectId: id(),
    agentId: id(),
    title: 'Weekly digest',
    instruction: 'Summarize what changed this week.',
    localTime: '2027-11-07T01:30',
    timeZone: 'America/New_York',
    expiresAt: '2027-11-07T08:00:00Z',
    ...over,
  }).success;

describe('one-shot routine contracts', () => {
  it('defaults to unpaid, skip and a fresh context, with bounded spend', () => {
    expect(terms()).toBe(true);
    expect(terms({ spendLimitMicros: 0, missedTrigger: 'catch_up_once' })).toBe(true);
    expect(terms({ spendLimitMicros: 1_000_000 })).toBe(true);
    expect(terms({ spendLimitMicros: 1_000_001 })).toBe(false);
    expect(terms({ spendLimitMicros: 0.5 })).toBe(false);
    expect(terms({ spendLimitMicros: -1 })).toBe(false);
    expect(terms({ missedTrigger: 'catch_up_all' })).toBe(false);
    expect(terms({ context: { kind: 'fresh' } })).toBe(true);
    expect(terms({ context: { kind: 'continuing' } })).toBe(false);
    expect(terms({ context: { kind: 'fresh', sessionId: id() } })).toBe(false);
  });

  it('takes a wall-clock minute, an IANA zone and an explicit fold', () => {
    expect(terms({ fold: 'later' })).toBe(true);
    expect(terms({ fold: null })).toBe(true);
    expect(terms({ fold: 'both' })).toBe(false);
    for (const t of [
      '2027-11-07 01:30',
      '2027-11-07T01:30:00',
      '2027-02-30T09:00',
      '2027-11-07T24:00',
    ])
      expect(RoutineLocalTime.safeParse(t).success, t).toBe(false);
    expect(RoutineLocalTime.safeParse('2028-02-29T09:00').success).toBe(true);
    for (const z of ['Europe/Berlin', 'UTC', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5'])
      expect(RoutineTimeZone.safeParse(z).success, z).toBe(true);
    for (const z of ['utc', 'EST', '+05:00', 'Europe//Berlin', 'Europe/', ''])
      expect(RoutineTimeZone.safeParse(z).success, z).toBe(false);
  });

  it('is strict and needs the basis to approve', () => {
    expect(terms({ sponsorId: id() })).toBe(false);
    expect(terms({ previewBasis: `sha256:${'a'.repeat(64)}` })).toBe(false);
    const approval = {
      projectId: id(),
      agentId: id(),
      title: 'T',
      instruction: 'I',
      localTime: '2027-01-04T09:00',
      timeZone: 'Europe/Berlin',
      expiresAt: '2027-01-04T10:00:00Z',
    };
    expect(OneShotRoutineApproval.safeParse(approval).success).toBe(false);
    expect(
      OneShotRoutineApproval.safeParse({ ...approval, previewBasis: `sha256:${'a'.repeat(64)}` })
        .success,
    ).toBe(true);
    expect(
      OneShotRoutineApproval.safeParse({ ...approval, previewBasis: `sha256:${'A'.repeat(64)}` })
        .success,
    ).toBe(false);
  });

  it('keeps authority states apart from execution dispositions', () => {
    expect(RoutineDisposition.options).toEqual(
      expect.arrayContaining(['scheduled', 'queued', 'running', 'settled', 'skipped', 'expired']),
    );
    expect(RoutineDisposition.safeParse('consumed').success).toBe(false);
  });
});
