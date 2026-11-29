import { describe, expect, it } from 'vitest';
import { DEFAULT_TEST_PROFILE, testOutcome, testProfileOf, testSummary } from './test-runners.js';

const run = (exitCode: number | null, stdout: string, stderr = '', timedOut = false) => ({
  exitCode,
  stdout,
  stderr,
  timedOut,
});

// Footers captured from the pinned images (node:22 TAP reporter, python 3.13 unittest -v).
const nodeFooter = (c: {
  tests: number;
  pass: number;
  fail?: number;
  cancelled?: number;
  skipped?: number;
  todo?: number;
}) =>
  `# tests ${c.tests}\n# suites 0\n# pass ${c.pass}\n# fail ${c.fail ?? 0}\n# cancelled ${c.cancelled ?? 0}\n# skipped ${c.skipped ?? 0}\n# todo ${c.todo ?? 0}\n# duration_ms 35.717375\n`;
const NODE_PASS = `TAP version 13\n# Subtest: a\nok 1 - a\n  ---\n  duration_ms: 0.30675\n  type: 'test'\n  ...\n1..1\n${nodeFooter({ tests: 1, pass: 1 })}`;
const NODE_EMPTY = `TAP version 13\n1..0\n${nodeFooter({ tests: 0, pass: 0 })}`;
const NODE_SKIPPED = `TAP version 13\n# Subtest: s1\nok 1 - s1 # SKIP\n# Subtest: s2\nok 2 - s2 # SKIP later\n1..2\n${nodeFooter({ tests: 2, pass: 0, skipped: 2 })}`;
const NODE_TODO = `TAP version 13\n# Subtest: t1\nnot ok 1 - t1 # TODO\n# Subtest: t2\nok 2 - t2 # TODO\n1..2\n${nodeFooter({ tests: 2, pass: 0, todo: 2 })}`;
const NODE_MIXED = `TAP version 13\nok 1 - p\nok 2 - s # SKIP\n1..2\n${nodeFooter({ tests: 2, pass: 1, skipped: 1 })}`;
const NODE_MISSING = `TAP version 13\n# Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lodash' imported from /w/a.test.mjs\nnot ok 1 - a.test.mjs\n1..1\n${nodeFooter({ tests: 1, pass: 0, fail: 1 })}`;
const PY = (ran: number, status: string) =>
  `\n----------------------------------------------------------------------\nRan ${ran} test${ran === 1 ? '' : 's'} in 0.000s\n\n${status}\n`;
const PY_PASS = `test_a (test_a.T.test_a) ... ok\n${PY(1, 'OK')}`;
const PY_EMPTY = PY(0, 'NO TESTS RAN');
const PY_SKIPPED = `test_a (test_a.T.test_a) ... skipped 'x'\ntest_b (test_a.T.test_b) ... skipped 'y'\n${PY(2, 'OK (skipped=2)')}`;
const PY_XFAIL = `test_a (test_a.T.test_a) ... expected failure\n${PY(1, 'OK (expected failures=1)')}`;
const PY_MIXED = `test_a (test_a.T.test_a) ... ok\ntest_b (test_a.T.test_b) ... skipped 'x'\n${PY(2, 'OK (skipped=1)')}`;
const PY_MISSING = `ImportError: Failed to import test module: test_b\nModuleNotFoundError: No module named 'requests'\n${PY(1, 'FAILED (errors=1)')}`;
const PY_FAIL = PY(
  6,
  'FAILED (failures=1, errors=1, skipped=1, expected failures=1, unexpected successes=1)',
);

describe('test outcomes (ADR-0074)', () => {
  it('passes only with a complete summary, exit zero and at least one ordinary pass', () => {
    expect(testOutcome('node_test', run(0, NODE_PASS))).toEqual({
      outcome: 'passed',
      tests: 1,
      failed: 0,
      passing: 1,
      skipped: 0,
      todo: 0,
      expectedFailures: null,
    });
    expect(testOutcome('python_unittest', run(0, '', PY_PASS))).toEqual({
      outcome: 'passed',
      tests: 1,
      failed: 0,
      passing: 1,
      skipped: 0,
      todo: null,
      expectedFailures: 0,
    });
    expect(testOutcome('node_test', run(0, NODE_MIXED))).toMatchObject({
      outcome: 'passed',
      passing: 1,
      skipped: 1,
    });
    expect(testOutcome('python_unittest', run(0, '', PY_MIXED))).toMatchObject({
      outcome: 'passed',
      tests: 2,
      passing: 1,
      skipped: 1,
    });
  });

  it('a suite whose every test was skipped, TODO or an expected failure is all_skipped', () => {
    expect(testOutcome('node_test', run(0, NODE_SKIPPED))).toEqual({
      outcome: 'all_skipped',
      tests: 2,
      failed: 0,
      passing: 0,
      skipped: 2,
      todo: 0,
      expectedFailures: null,
    });
    expect(testOutcome('node_test', run(0, NODE_TODO))).toMatchObject({
      outcome: 'all_skipped',
      passing: 0,
      todo: 2,
    });
    expect(testOutcome('python_unittest', run(0, '', PY_SKIPPED))).toMatchObject({
      outcome: 'all_skipped',
      tests: 2,
      passing: 0,
      skipped: 2,
    });
    expect(testOutcome('python_unittest', run(0, '', PY_XFAIL))).toMatchObject({
      outcome: 'all_skipped',
      tests: 1,
      passing: 0,
      expectedFailures: 1,
    });
  });

  it('exit zero with zero tests is no_tests, never passed', () => {
    expect(testOutcome('node_test', run(0, NODE_EMPTY)).outcome).toBe('no_tests');
    expect(testOutcome('python_unittest', run(5, '', PY_EMPTY)).outcome).toBe('no_tests');
  });

  it('exit zero without a readable summary is unreadable_report', () => {
    const none = {
      outcome: 'unreadable_report',
      tests: null,
      failed: null,
      passing: null,
      skipped: null,
      todo: null,
      expectedFailures: null,
    };
    expect(testOutcome('node_test', run(0, 'nothing here'))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', 'nothing here'))).toEqual(none);
    // Truncated footers: the log was cut (the sandbox keeps the head of a long output).
    expect(
      testOutcome('node_test', run(0, NODE_PASS.slice(0, NODE_PASS.indexOf('# skipped')))),
    ).toEqual(none);
    expect(testOutcome('node_test', run(0, NODE_PASS.replace(/# duration_ms .*\n$/, '')))).toEqual(
      none,
    );
    expect(testOutcome('python_unittest', run(0, '', PY_PASS.replace(/OK\n$/, '')))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', PY_SKIPPED.replace(/\)\n$/, '')))).toEqual(
      none,
    );
    // Inconsistent counts: parts that do not add up, or a status that contradicts them.
    expect(testOutcome('node_test', run(0, NODE_PASS.replace('# tests 1', '# tests 3')))).toEqual(
      none,
    );
    expect(testOutcome('node_test', run(0, NODE_SKIPPED.replace('# pass 0', '# pass 1')))).toEqual(
      none,
    );
    expect(testOutcome('python_unittest', run(0, '', PY(1, 'OK (skipped=2)')))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', PY(2, 'OK (failures=1)')))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', PY(2, 'FAILED')))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', PY(2, 'NO TESTS RAN')))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', PY(0, 'OK')))).toEqual(none);
    expect(testOutcome('python_unittest', run(0, '', PY(2, 'OK (passed=2)')))).toEqual(none);
  });

  it("reads only the runner's own footer, not counts a test prints", () => {
    // A partial footer printed by a test before the runner's is ignored.
    expect(testOutcome('node_test', run(0, `# tests 9\n# pass 9\n${NODE_SKIPPED}`)).outcome).toBe(
      'all_skipped',
    );
    // A complete footer on the wrong stream, after the runner's, or twice is no summary.
    expect(testOutcome('node_test', run(0, NODE_SKIPPED, NODE_PASS)).outcome).toBe('all_skipped');
    expect(testOutcome('node_test', run(0, '', NODE_PASS)).outcome).toBe('unreadable_report');
    expect(testOutcome('node_test', run(0, `${NODE_SKIPPED}# pass 1\n`)).outcome).toBe(
      'unreadable_report',
    );
    expect(testOutcome('python_unittest', run(0, PY_PASS, PY_SKIPPED)).outcome).toBe('all_skipped');
    expect(
      testSummary('python_unittest', { stdout: '', stderr: `${PY_SKIPPED}${PY(5, 'OK')}` }),
    ).toBeNull();
    expect(
      testSummary('python_unittest', { stdout: '', stderr: `${PY_SKIPPED}\n\n` }),
    ).toMatchObject({
      tests: 2,
      passing: 0,
    });
  });

  it('missing packages, failures, timeouts and unsupported runners', () => {
    expect(testOutcome('node_test', run(1, NODE_MISSING)).outcome).toBe('missing_dependencies');
    expect(testOutcome('python_unittest', run(1, '', PY_MISSING)).outcome).toBe(
      'missing_dependencies',
    );
    expect(testOutcome('python_unittest', run(1, '', PY_FAIL))).toEqual({
      outcome: 'failed',
      tests: 6,
      failed: 3,
      passing: 1,
      skipped: 1,
      todo: null,
      expectedFailures: 1,
    });
    // A failing run without a summary still failed (its exit code says so).
    expect(testOutcome('node_test', run(1, 'crash')).outcome).toBe('failed');
    // Exit zero with reported failures is not a pass.
    expect(
      testOutcome('node_test', run(0, nodeFooter({ tests: 2, pass: 1, fail: 1 }))).outcome,
    ).toBe('failed');
    expect(testOutcome('node_test', run(null, NODE_PASS, '', true)).outcome).toBe('timed_out');
    expect(testOutcome('node_test', null)).toEqual({
      outcome: 'unsupported_runner',
      tests: null,
      failed: null,
      passing: null,
      skipped: null,
      todo: null,
      expectedFailures: null,
    });
  });

  it('reads stored snapshots defensively', () => {
    expect(testProfileOf(null)).toEqual(DEFAULT_TEST_PROFILE);
    expect(testProfileOf({ runner: 'python_unittest', version: 3, timeoutSeconds: 60 })).toEqual({
      runner: 'python_unittest',
      version: 3,
      timeoutSeconds: 60,
    });
    expect(testProfileOf({ runner: 'bash', version: 1, timeoutSeconds: 60 })).toEqual(
      DEFAULT_TEST_PROFILE,
    );
    expect(testProfileOf({ runner: 'node_test', version: 1, timeoutSeconds: 9999 })).toEqual(
      DEFAULT_TEST_PROFILE,
    );
  });
});
