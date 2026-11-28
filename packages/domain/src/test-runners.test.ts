import { describe, expect, it } from 'vitest';
import { DEFAULT_TEST_PROFILE, testOutcome, testProfileOf } from './test-runners.js';

const run = (exitCode: number | null, stdout: string, stderr = '', timedOut = false) => ({
  exitCode,
  stdout,
  stderr,
  timedOut,
});

// Output captured from the pinned images (node:22 TAP reporter, python 3.13 unittest -v).
const NODE_PASS =
  'TAP version 13\nok 1 - a\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n';
const NODE_EMPTY =
  'TAP version 13\n1..0\n# tests 0\n# suites 0\n# pass 0\n# fail 0\n# cancelled 0\n';
const NODE_MISSING =
  "TAP version 13\n# Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'lodash' imported from /w/a.test.mjs\nnot ok 1 - a.test.mjs\n1..1\n# tests 1\n# pass 0\n# fail 1\n# cancelled 0\n";
const PY_PASS = 'test_a (test_a.T.test_a) ... ok\n\n------\nRan 1 test in 0.000s\n\nOK\n';
const PY_EMPTY = '\n------\nRan 0 tests in 0.000s\n\nNO TESTS RAN\n';
const PY_MISSING =
  "ImportError: Failed to import test module: test_b\nModuleNotFoundError: No module named 'requests'\n\nRan 1 test in 0.000s\n\nFAILED (errors=1)\n";
const PY_FAIL = 'Ran 3 tests in 0.010s\n\nFAILED (failures=1, errors=1)\n';

describe('test outcomes (ADR-0074)', () => {
  it('passes only with at least one test and exit zero', () => {
    expect(testOutcome('node_test', run(0, NODE_PASS))).toEqual({
      outcome: 'passed',
      tests: 1,
      failed: 0,
    });
    expect(testOutcome('python_unittest', run(0, '', PY_PASS))).toEqual({
      outcome: 'passed',
      tests: 1,
      failed: 0,
    });
  });

  it('exit zero with zero tests (or no count at all) is no_tests, never passed', () => {
    expect(testOutcome('node_test', run(0, NODE_EMPTY)).outcome).toBe('no_tests');
    expect(testOutcome('node_test', run(0, 'nothing here')).outcome).toBe('no_tests');
    expect(testOutcome('python_unittest', run(5, '', PY_EMPTY)).outcome).toBe('no_tests');
  });

  it('missing packages, failures, timeouts and unsupported runners', () => {
    expect(testOutcome('node_test', run(1, NODE_MISSING)).outcome).toBe('missing_dependencies');
    expect(testOutcome('python_unittest', run(1, '', PY_MISSING)).outcome).toBe(
      'missing_dependencies',
    );
    expect(testOutcome('python_unittest', run(1, '', PY_FAIL))).toEqual({
      outcome: 'failed',
      tests: 3,
      failed: 2,
    });
    expect(testOutcome('node_test', run(null, NODE_PASS, '', true)).outcome).toBe('timed_out');
    expect(testOutcome('node_test', null)).toEqual({
      outcome: 'unsupported_runner',
      tests: null,
      failed: null,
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
