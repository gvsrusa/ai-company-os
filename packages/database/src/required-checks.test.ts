import { describe, expect, it } from 'vitest';
import {
  evaluateRequiredChecks,
  evaluateRequirement,
  requiredChecksDigest,
  type ObservedCheckRun,
} from './required-checks.js';

const HEAD = 'a'.repeat(40);
const ACTIONS = { id: '15368', slug: 'github-actions' };
const OTHER = { id: '999', slug: 'other-ci' };
const run = (over: Partial<ObservedCheckRun>): ObservedCheckRun => ({
  id: '1',
  name: 'integration',
  status: 'completed',
  conclusion: 'success',
  app: ACTIONS,
  startedAt: '2026-11-28T10:00:00.000Z',
  completedAt: '2026-11-28T10:05:00.000Z',
  ...over,
});
const req = (name: string, appId: string | null = ACTIONS.id) => ({
  name,
  appId,
  appSlug: appId ? 'github-actions' : null,
});
const read = (runs: ObservedCheckRun[], completeness: 'complete' | 'truncated' = 'complete') => ({
  headSha: HEAD,
  completeness,
  runs,
});

describe('required checks (ADR-0079)', () => {
  it('passes only a completed success of the pinned app', () => {
    expect(evaluateRequirement(req('integration'), [run({})]).result).toBe('passed');
    expect(evaluateRequirement(req('integration'), [run({ app: OTHER })]).result).toBe('missing');
    expect(evaluateRequirement(req('integration'), [run({ conclusion: 'skipped' })]).result).toBe(
      'not_passed',
    );
    expect(
      evaluateRequirement(req('integration'), [run({ status: 'in_progress', conclusion: null })])
        .result,
    ).toBe('pending');
  });

  it('the newest matching run decides: a newer pending or failed rerun outranks a success', () => {
    const old = run({ id: '10' });
    const newer = (o: Partial<ObservedCheckRun>) =>
      run({ id: '11', startedAt: '2026-11-28T11:00:00.000Z', ...o });
    expect(
      evaluateRequirement(req('integration'), [old, newer({ status: 'queued', conclusion: null })])
        .result,
    ).toBe('pending');
    expect(
      evaluateRequirement(req('integration'), [newer({ conclusion: 'failure' }), old]).result,
    ).toBe('not_passed');
    // Same start time: the higher run id is newer.
    expect(
      evaluateRequirement(req('integration'), [
        run({ id: '9', conclusion: 'failure' }),
        run({ id: '12' }),
      ]).run?.id,
    ).toBe('12');
  });

  it('an unpinned name reported by two apps is ambiguous; runs without an id never count', () => {
    expect(
      evaluateRequirement(req('integration', null), [run({}), run({ id: '2', app: OTHER })]).result,
    ).toBe('ambiguous');
    expect(evaluateRequirement(req('integration', null), [run({})]).result).toBe('passed');
    expect(evaluateRequirement(req('integration'), [run({ id: null })]).result).toBe('missing');
  });

  it('is met only on a complete read of the head; a partial read shows failures, never success', () => {
    const lint = run({ id: '3', name: 'lint' });
    expect(evaluateRequiredChecks([req('integration')], read([run({})]), HEAD).met).toBe(true);
    // Unrelated green CI does not satisfy a missing required check.
    const missing = evaluateRequiredChecks([req('integration')], read([lint]), HEAD);
    expect(missing.met).toBe(false);
    expect(missing.outcomes[0]!.result).toBe('missing');
    const partial = evaluateRequiredChecks(
      [req('integration'), req('lint')],
      read([run({ conclusion: 'failure' }), lint], 'truncated'),
      HEAD,
    );
    expect(partial.met).toBe(false);
    expect(partial.outcomes.map((o) => o.result)).toEqual(['not_passed', 'not_read']);
    // A read of another commit judges nothing.
    const other = evaluateRequiredChecks(
      [req('integration')],
      { ...read([run({})]), headSha: 'b'.repeat(40) },
      HEAD,
    );
    expect(other.outcomes[0]!.result).toBe('not_read');
  });

  it('the policy digest ignores order and display slugs', () => {
    const a = requiredChecksDigest([req('lint'), req('integration')]);
    expect(requiredChecksDigest([req('integration'), { ...req('lint'), appSlug: 'x' }])).toBe(a);
    expect(requiredChecksDigest([req('integration', OTHER.id), req('lint')])).not.toBe(a);
  });
});
