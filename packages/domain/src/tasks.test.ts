import { describe, expect, it } from 'vitest';
import { allowedTransitions, canTransition, TASK_STATES } from './tasks.js';

describe('task state machine (SAD §9.1)', () => {
  it('an agent run can never accept work (WORK-005)', () => {
    for (const from of TASK_STATES) expect(canTransition(from, 'accepted', 'system')).toBe(false);
  });
  it('only a human accepts, and only from review', () => {
    expect(TASK_STATES.filter((s) => canTransition(s, 'accepted', 'human'))).toEqual(['in_review']);
  });
  it('runs start only from ready and only by the system', () => {
    expect(TASK_STATES.filter((s) => canTransition(s, 'running', 'system'))).toEqual(['ready']);
    expect(canTransition('ready', 'running', 'human')).toBe(false);
  });
  it('terminal states have no exits', () => {
    expect(allowedTransitions('accepted', 'human')).toEqual([]);
    expect(allowedTransitions('cancelled', 'human')).toEqual([]);
  });
  it('rework and retry are explicit human decisions', () => {
    expect(canTransition('in_review', 'ready', 'human')).toBe(true);
    expect(canTransition('failed', 'ready', 'human')).toBe(true);
    expect(canTransition('failed', 'ready', 'system')).toBe(false);
  });
  it('a cancelled run returns its task to ready', () => {
    expect(canTransition('running', 'ready', 'system')).toBe(true);
  });
});
