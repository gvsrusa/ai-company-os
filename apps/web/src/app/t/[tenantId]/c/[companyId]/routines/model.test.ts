import { describe, expect, it } from 'vitest';
import {
  dollars,
  every,
  micros,
  offset,
  provisionalExpiry,
  scheduleText,
  utc,
  wall,
} from './model';

describe('recurring routines model', () => {
  it('names intervals by their largest whole unit and describes schedules', () => {
    expect(every(900)).toBe('every 15 minutes');
    expect(every(3_600)).toBe('every hour');
    expect(every(172_800)).toBe('every 2 days');
    expect(every(604_800)).toBe('every week');
    expect(every(901)).toBe('every 901 seconds');
    expect(scheduleText({ kind: 'cron', expression: '30 7 * * 1-5' }, 'Europe/Berlin')).toBe(
      'cron 30 7 * * 1-5 (Europe/Berlin)',
    );
  });
});

describe('routines model', () => {
  it('formats money, offsets and instants', () => {
    expect(dollars(0)).toBe('$0 (unpaid)');
    expect(dollars(250_000)).toBe('$0.25');
    expect(offset(-18_000)).toBe('UTC-05:00');
    expect(offset(19_800)).toBe('UTC+05:30');
    expect(utc('2027-03-14T07:30:00.000Z')).toBe('2027-03-14 07:30 UTC');
    expect(wall('2027-03-14T02:30')).toBe('2027-03-14 02:30');
  });

  it('parses dollars to micros and refuses anything else', () => {
    expect(micros('')).toBe(0);
    expect(micros('0.25')).toBe(250_000);
    expect(micros('1')).toBe(1_000_000);
    expect(micros('-1')).toBeNull();
    expect(micros('1e3')).toBeNull();
  });

  it('puts the provisional expiry a day after the wall clock read as UTC', () => {
    expect(provisionalExpiry('2027-11-07T01:30')).toBe('2027-11-08T01:30:00.000Z');
  });
});
