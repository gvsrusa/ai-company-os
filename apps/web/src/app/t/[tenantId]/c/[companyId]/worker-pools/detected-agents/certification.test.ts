import { describe, expect, it } from 'vitest';
import {
  HARNESS_CHECKS,
  HarnessTupleState,
  type HarnessBackendCertification,
  type HarnessCheck,
} from '@aicos/contracts';
import { CHECK_LABEL, TUPLE_STATE, explainTuple, unmetSummary } from './certification';

const check = (met: boolean): HarnessCheck => ({
  check: 'isolatingRuntime',
  met,
  observedBy: met ? 'platform' : 'notObserved',
  detail: 'x',
});

describe('harness certification words (ADR-0229)', () => {
  it('names every state, and only a current certification reads as healthy', () => {
    for (const s of HarnessTupleState.options) {
      expect(TUPLE_STATE[s].text.length).toBeGreaterThan(0);
      expect(explainTuple({ state: s } as HarnessBackendCertification).length).toBeGreaterThan(0);
    }
    const healthy = HarnessTupleState.options.filter((s) => TUPLE_STATE[s].badge === 'healthy');
    expect(healthy).toEqual(['certified']);
    expect(TUPLE_STATE.drifted.badge).toBe('failed');
  });

  it('labels every check and summarizes unmet ones', () => {
    for (const c of HARNESS_CHECKS) expect(CHECK_LABEL[c]).toBeTruthy();
    expect(unmetSummary([])).toBe('No prerequisites apply.');
    expect(unmetSummary([check(true)])).toBe('Every prerequisite is met.');
    expect(unmetSummary([check(true), check(false), check(false)])).toBe(
      '2 of 3 prerequisites unmet.',
    );
  });
});
