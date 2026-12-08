import { describe, expect, it } from 'vitest';
import { failure, isEditable, isRemovable, moved, recovery, status, targetLabel } from './model';

describe('draft queue model (14d)', () => {
  it('moves a draft within bounds', () => {
    expect(moved(['a', 'b', 'c'], 'c', -1)).toEqual(['a', 'c', 'b']);
    expect(moved(['a', 'b', 'c'], 'a', 1)).toEqual(['b', 'a', 'c']);
    expect(moved(['a', 'b', 'c'], 'a', -1)).toEqual(['a', 'b', 'c']);
    expect(moved(['a', 'b', 'c'], 'c', 5)).toEqual(['a', 'b', 'c']);
    expect(moved(['a', 'b'], 'x', 1)).toEqual(['a', 'b']);
  });

  it('says every state in words and offers recovery only where it applies', () => {
    const base = { deliveryMode: 'interject' as const, failure: null, command: null };
    expect(status({ ...base, state: 'submitted' }).label).toMatch(/waiting/);
    expect(status({ ...base, deliveryMode: 'queue', state: 'submitted' }).label).toMatch(/message/);
    expect(status({ ...base, state: 'acknowledged' }).tone).toBe('done');
    expect(status({ ...base, state: 'outcome_unknown' }).label).toBe('Delivery unknown');
    const returned = {
      state: 'queued' as const,
      failure: { code: 'session_interjection_target_completed', detail: null },
    };
    expect(status({ ...base, ...returned }).label).toMatch(/Returned/);
    expect(recovery(returned)).toMatch(/Choose another turn/);
    expect(recovery({ state: 'queued', failure: null })).toBeNull();
    expect(recovery({ state: 'acknowledged', failure: null })).toBeNull();
    expect(recovery({ state: 'failed', failure: { code: 'x', detail: 'Busy.' } })).toMatch(
      /^Busy\./,
    );
    expect(recovery({ state: 'outcome_unknown', failure: null })).toMatch(/may or may not/);
  });

  it('fences in-flight and uncertain drafts', () => {
    expect(isEditable({ state: 'failed' })).toBe(true);
    expect(isEditable({ state: 'submitted' })).toBe(false);
    expect(isRemovable({ state: 'submitted', deliveryMode: 'interject' })).toBe(false);
    expect(isRemovable({ state: 'outcome_unknown', deliveryMode: 'interject' })).toBe(false);
    expect(isRemovable({ state: 'submitted', deliveryMode: 'queue' })).toBe(true);
    expect(isRemovable({ state: 'acknowledged', deliveryMode: 'interject' })).toBe(true);
  });

  it('maps refusals to sentences', () => {
    expect(failure(409, 'session_interjection_unsupported', undefined)).toMatch(/ordinary message/);
    expect(failure(412, undefined, undefined)).toMatch(/another tab/);
    expect(failure(404, undefined, undefined)).toMatch(/no longer available/);
    expect(failure(500, undefined, 'Boom.')).toBe('Boom.');
    expect(
      targetLabel({ identity: { turnId: '0b9e6a3c-1d2e' }, state: 'running', taskTitle: null }),
    ).toBe('turn 0b9e6a3c (running)');
  });
});
