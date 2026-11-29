import { describe, expect, it } from 'vitest';
import { testReport } from './pool-contract.js';
import { poolReadyDespiteTests } from './pool-discrepancy.js';

const footer = (tests: number, pass: number, skipped: number) =>
  `TAP version 13\n1..${tests}\n# tests ${tests}\n# suites 0\n# pass ${pass}\n# fail 0\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n# duration_ms 34.1\n`;
const sandbox = (stdout: string) => ({
  exitCode: 0,
  stdout,
  stderr: '',
  timedOut: false,
  durationMs: 40,
});
const node = { runner: 'node_test' as const, version: 2, timeoutSeconds: 60 };

describe("a pool's ready pull request against the platform's own test report", () => {
  it('records the discrepancy when an all-skipped suite was opened ready (older pool build)', () => {
    // The pool's process exited 0, but the platform's re-parse says no test passed.
    const report = testReport(node, sandbox(footer(2, 0, 2)), 'sha256:x');
    expect(report).toMatchObject({ outcome: 'all_skipped', passed: false });
    const note = poolReadyDespiteTests(report, false);
    expect(note).toMatch(/opened this pull request ready for review/);
    expect(note).toMatch(/all skipped: the tests did not pass/);
  });
  it('says nothing when the pool kept it a draft or the tests passed', () => {
    const skipped = testReport(node, sandbox(footer(2, 0, 2)), 'sha256:x');
    expect(poolReadyDespiteTests(skipped, true)).toBeNull();
    const passed = testReport(node, sandbox(footer(2, 2, 0)), 'sha256:x');
    expect(poolReadyDespiteTests(passed, false)).toBeNull();
  });
});
