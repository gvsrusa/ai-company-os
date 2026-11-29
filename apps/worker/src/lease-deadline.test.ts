import { describe, expect, it } from 'vitest';
import {
  grantedSpanMs,
  LeaseDeadline,
  POOL_LEASE_MAX_MS,
  POOL_LEASE_SAFETY_MS,
  type LeaseClock,
} from './lease-deadline.js';
import { manualClock } from './test-clock.js';

const SERVER = Date.parse('2026-11-29T10:00:00.000Z');
const at = (ms: number) => new Date(SERVER + ms).toISOString();
const date = (ms: number) => new Date(SERVER + ms).toUTCString();

describe('grantedSpanMs (ADR-0155)', () => {
  it("measures the span on the control plane's own clock, capped at the lease length", () => {
    expect(grantedSpanMs(at(60_000), date(0))).toBe(60_000);
    expect(grantedSpanMs(at(30_000), date(0))).toBe(30_000);
    // A server answering with a far-future expiry cannot lengthen the lease past 60 s.
    expect(grantedSpanMs(at(3_600_000), date(0))).toBe(POOL_LEASE_MAX_MS);
    // An expiry already behind the server's own clock grants nothing.
    expect(grantedSpanMs(at(-5_000), date(0))).toBe(0);
    // No usable Date header: the platform's lease length.
    expect(grantedSpanMs(at(10_000), null)).toBe(POOL_LEASE_MAX_MS);
    expect(grantedSpanMs(at(10_000), 'not a date')).toBe(POOL_LEASE_MAX_MS);
    expect(grantedSpanMs('garbage', date(0))).toBe(0);
  });

  it("ignores this machine's wall clock entirely (skew between the two machines)", () => {
    // Same server answer, whatever the local wall time: the span depends only on server times.
    const real = Date.now;
    try {
      Date.now = () => SERVER + 3_600_000; // local clock an hour ahead
      expect(grantedSpanMs(at(20_000), date(0))).toBe(20_000);
      Date.now = () => SERVER - 3_600_000; // an hour behind
      expect(grantedSpanMs(at(20_000), date(0))).toBe(20_000);
    } finally {
      Date.now = real;
    }
  });
});

describe('LeaseDeadline (ADR-0155)', () => {
  const S = POOL_LEASE_SAFETY_MS;

  function arm(sentAt = 0, span = 20_000) {
    const clock = manualClock(sentAt);
    let expiries = 0;
    const d = new LeaseDeadline(sentAt, at(span), date(0), () => (expiries += 1), { clock });
    return { clock, d, expired: () => expiries };
  }

  it('is armed on acquisition, counted from when the request was sent, minus the margin', () => {
    const clock = manualClock(0);
    let expiries = 0;
    // The answer arrived 5 s after the request was sent: those 5 s are not granted again.
    clock.advance(5_000);
    const d = new LeaseDeadline(0, at(20_000), date(0), () => (expiries += 1), { clock });
    expect(d.remainingMs()).toBe(20_000 - S - 5_000);
    clock.advance(20_000 - S - 5_000 - 1);
    expect(expiries).toBe(0);
    clock.advance(1);
    expect(expiries).toBe(1);
    expect(d.expired).toBe(true);
  });

  it('a successful renewal moves the deadline; the job lives past the first one', () => {
    const { clock, d, expired } = arm();
    clock.advance(10_000);
    expect(d.confirm(10_000, at(30_000), date(10_000))).toBe(true);
    clock.advance(9_000); // past the first deadline (18 s)
    expect(expired()).toBe(0);
    expect(d.remainingMs()).toBe(9_000); // deadline 10 s + 20 s - margin = 28 s
    clock.advance(9_000);
    expect(expired()).toBe(1);
  });

  it('a lost renewal response leaves the last confirmed deadline in force', () => {
    const { clock, d, expired } = arm();
    clock.advance(10_000); // renewal sent, its answer never arrives: nothing confirms
    clock.advance(20_000 - S - 10_000);
    expect(expired()).toBe(1);
    expect(d.expired).toBe(true);
  });

  it('a renewal answered after expiry never revives the claim', () => {
    const { clock, d, expired } = arm();
    clock.advance(10_000);
    const sent = clock.now();
    clock.advance(20_000); // expired while the renewal was in flight
    expect(expired()).toBe(1);
    // The platform did renew it (late success): the claim stays lost.
    expect(d.confirm(sent, at(30_000), date(10_000))).toBe(false);
    expect(d.expired).toBe(true);
    expect(d.remainingMs()).toBe(0);
    clock.advance(60_000);
    expect(expired()).toBe(1);
  });

  it('an older answer arriving after a newer one never shortens the deadline', () => {
    const { clock, d } = arm();
    clock.advance(4_000);
    const first = clock.now();
    clock.advance(4_000);
    const second = clock.now();
    expect(d.confirm(second, at(28_000), date(8_000))).toBe(true);
    const after = d.remainingMs();
    expect(d.confirm(first, at(24_000), date(4_000))).toBe(false);
    expect(d.remainingMs()).toBe(after);
  });

  it('a renewal whose span already passed locally is not a confirmation', () => {
    const { clock, d } = arm();
    clock.advance(15_000);
    // Sent at 0, granting 5 s: already over by now.
    expect(d.confirm(0, at(5_000), date(0))).toBe(false);
    expect(d.expired).toBe(false);
  });

  it('a lease with no usable span expires at once; nothing could start under it', () => {
    const clock = manualClock(0);
    let expiries = 0;
    const d = new LeaseDeadline(0, at(1_000), date(0), () => (expiries += 1), { clock });
    expect(expiries).toBe(1);
    expect(d.expired).toBe(true);
    expect(clock.pending()).toBe(0);
  });

  it('a late timer cannot extend authority: the deadline is also checked on read', () => {
    const clock = manualClock(0);
    let expiries = 0;
    // A clock whose timers never fire (a blocked event loop).
    const stuck: LeaseClock = { now: clock.now, setTimer: () => () => undefined };
    const d = new LeaseDeadline(0, at(20_000), date(0), () => (expiries += 1), { clock: stuck });
    clock.advance(20_000 - S);
    expect(d.expired).toBe(true);
    expect(expiries).toBe(1);
  });

  it('close ends it: no expiry afterwards, and no renewal is accepted', () => {
    const { clock, d, expired } = arm();
    d.close();
    expect(clock.pending()).toBe(0);
    clock.advance(60_000);
    expect(expired()).toBe(0);
    expect(d.confirm(60_000, at(80_000), date(60_000))).toBe(false);
  });
});
