import { describe, expect, it } from 'vitest';
import { TestReport } from '@aicos/contracts';
import { pullRequestText, testCountText, testReport } from './pool-contract.js';

const footer = (tests: number, pass: number, skipped: number, todo = 0) =>
  `TAP version 13\n1..${tests}\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo ${todo}\n# duration_ms 34.1\n`;
const sandbox = (stdout: string, stderr = '', exitCode = 0) => ({
  exitCode,
  stdout,
  stderr,
  timedOut: false,
  durationMs: 40,
});
const node = { runner: 'node_test' as const, version: 2, timeoutSeconds: 60 };
const py = { runner: 'python_unittest' as const, version: 1, timeoutSeconds: 60 };
const text = (report: ReturnType<typeof testReport>) =>
  pullRequestText({ runId: 'r1', taskTitle: 'Add', paths: ['a.mjs'], report });

describe('test report and pull request text (ADR-0074)', () => {
  it('an all-skipped suite is a draft that says so', () => {
    const r = testReport(node, sandbox(footer(2, 0, 2)), 'sha256:x');
    expect(r).toMatchObject({ outcome: 'all_skipped', passed: false, tests: 2, skipped: 2 });
    expect(TestReport.parse(r)).toEqual(r);
    const t = text(r);
    expect(t.title).toBe('[AI] Add (all tests skipped)');
    expect(t.body).toContain('no test passed: every test was skipped, TODO or an expected failure');
    expect(t.body).toContain('2 tests: 2 skipped');
    expect(t.body).toContain('Kept as a draft: no test passed outright.');
  });

  it('an unreadable report is a draft that says so', () => {
    const r = testReport(py, sandbox('', 'Ran 2 tests in 0.001s\n\n'), 'sha256:x');
    expect(r).toMatchObject({ outcome: 'unreadable_report', passed: false, tests: null });
    const t = text(r);
    expect(t.title).toBe('[AI] Add (test report unreadable)');
    expect(t.body).toContain('no complete test summary reported');
    expect(t.body).toContain("Kept as a draft: the runner's summary was missing");
  });

  it('one pass and one skip is ready, with the counts in the body', () => {
    const r = testReport(node, sandbox(footer(3, 1, 1, 1)), 'sha256:x');
    expect(r).toMatchObject({ outcome: 'passed', passed: true, passing: 1, skipped: 1, todo: 1 });
    const t = text(r);
    expect(t.title).toBe('[AI] Add');
    expect(t.body).toContain('passed (3 tests: 1 passed, 1 skipped, 1 TODO)');
    expect(t.body).not.toContain('Kept as a draft');
  });

  it('historical reports (recorded before skip counts) still parse and read', () => {
    const old = {
      runner: 'node_test',
      profileVersion: 0,
      command: 'node --test --test-reporter=tap',
      image: 'node:22',
      outcome: 'passed',
      tests: 4,
      failed: 0,
      passed: true,
      exitCode: 0,
      timedOut: false,
      logSha256: null,
    };
    expect(TestReport.parse(old)).toEqual(old);
    expect(testCountText(old)).toBe('4 tests');
  });
});
