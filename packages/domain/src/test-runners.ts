/**
 * Repository test runners (ADR-0074). A repository's test profile names one runner; the runner
 * is a fixed command in a pinned, offline sandbox image. Nobody supplies a command line: an
 * owner or admin picks a runner and a timeout, and the worker runs exactly the runner's command.
 *
 * The report is computed from the sandbox output by the platform (and by a private pool for its
 * own draft decision), never taken from what a pool claims. A run passes only when the suite ran
 * at least one test, every test passed and nothing timed out.
 */
export const TEST_RUNNERS = ['node_test', 'python_unittest'] as const;
export type TestRunner = (typeof TEST_RUNNERS)[number];

export interface TestRunnerSpec {
  runner: TestRunner;
  label: string;
  /** Pinned by digest; the sandbox has no network, so dependencies are what the image holds. */
  image: string;
  argv: readonly string[];
  /** Environment for the sandbox beyond HOME/PATH (never secrets). */
  env: Readonly<Record<string, string>>;
  /** What the image holds offline, for the people choosing the runner. */
  offline: string;
}

export const TEST_RUNNER_SPECS: Readonly<Record<TestRunner, TestRunnerSpec>> = {
  node_test: {
    runner: 'node_test',
    label: 'Node.js test runner',
    image:
      'node:22-trixie-slim@sha256:68c76cfad89921b927eae28ba21407475e29d0ce450afcdbe70c1532db042b64',
    argv: ['node', '--test', '--test-reporter=tap'],
    env: {},
    offline: 'Node.js 22 and its built-in modules; packages must be committed to the repository.',
  },
  python_unittest: {
    runner: 'python_unittest',
    label: 'Python unittest',
    image:
      'python:3.13.17-slim-trixie@sha256:d98cc29d3266e535dd9da1099688d9cb3ca4753813571e071763d17725460962',
    argv: ['python', '-m', 'unittest', 'discover', '-v'],
    env: { PYTHONDONTWRITEBYTECODE: '1' },
    offline: 'Python 3.13 and its standard library; packages must be committed to the repository.',
  },
};

export const testCommand = (runner: TestRunner): string => TEST_RUNNER_SPECS[runner].argv.join(' ');

/**
 * A suite runs inside one worker activity (the run_tests tool's bound is 3 minutes), so a profile
 * waits at most 150 s; the database allows up to 600 s for a later, longer-running worker path.
 */
export const TEST_TIMEOUT_SECONDS = { min: 30, max: 150, default: 120 } as const;

/** A run's snapshot of its repository's profile; version 0 is the platform default. */
export interface TestProfileSnapshot {
  runner: TestRunner;
  version: number;
  timeoutSeconds: number;
}

export const DEFAULT_TEST_PROFILE: TestProfileSnapshot = {
  runner: 'node_test',
  version: 0,
  timeoutSeconds: TEST_TIMEOUT_SECONDS.default,
};

/** Reads a stored snapshot defensively; anything unrecognised is the platform default. */
export function testProfileOf(v: unknown): TestProfileSnapshot {
  if (!v || typeof v !== 'object') return DEFAULT_TEST_PROFILE;
  const o = v as Record<string, unknown>;
  const runner = TEST_RUNNERS.find((r) => r === o.runner);
  const version = typeof o.version === 'number' && Number.isInteger(o.version) ? o.version : null;
  const timeout =
    typeof o.timeoutSeconds === 'number' &&
    Number.isInteger(o.timeoutSeconds) &&
    o.timeoutSeconds >= TEST_TIMEOUT_SECONDS.min &&
    o.timeoutSeconds <= TEST_TIMEOUT_SECONDS.max
      ? o.timeoutSeconds
      : null;
  if (!runner || version === null || version < 0 || timeout === null) return DEFAULT_TEST_PROFILE;
  return { runner, version, timeoutSeconds: timeout };
}

export const TEST_OUTCOMES = [
  'passed',
  'failed',
  'no_tests',
  'missing_dependencies',
  'timed_out',
  'unsupported_runner',
] as const;
export type TestOutcome = (typeof TEST_OUTCOMES)[number];

export interface TestRunOutput {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface TestCounts {
  outcome: TestOutcome;
  /** Tests the runner reported running; null when it reported no count. */
  tests: number | null;
  /** Failed (and errored) tests; null when not reported. */
  failed: number | null;
}

const lastNumber = (text: string, re: RegExp): number | null => {
  let n: number | null = null;
  for (const m of text.matchAll(re)) n = Number(m[1]);
  return n !== null && Number.isSafeInteger(n) ? n : null;
};

function counts(runner: TestRunner, out: string): { tests: number | null; failed: number | null } {
  if (runner === 'node_test') {
    const tests = lastNumber(out, /^# tests (\d+)$/gm);
    const fail = lastNumber(out, /^# fail (\d+)$/gm);
    const cancelled = lastNumber(out, /^# cancelled (\d+)$/gm);
    return {
      tests,
      failed: fail === null && cancelled === null ? null : (fail ?? 0) + (cancelled ?? 0),
    };
  }
  const tests = lastNumber(out, /^Ran (\d+) tests? in /gm);
  const summary = [...out.matchAll(/^FAILED \(([^)\n]*)\)$/gm)].at(-1)?.[1];
  if (summary === undefined) return { tests, failed: tests === null ? null : 0 };
  let failed = 0;
  for (const m of summary.matchAll(/\b(failures|errors|unexpected successes)=(\d+)/g))
    failed += Number(m[2]);
  return { tests, failed };
}

const MISSING_DEPENDENCY: Record<TestRunner, RegExp> = {
  // A bare package (not a relative file) the image does not hold.
  node_test: /Cannot find package '[^']+'|ERR_MODULE_NOT_FOUND[^\n]*package/,
  python_unittest: /ModuleNotFoundError: No module named /,
};

/**
 * The outcome of one sandboxed run of a runner (`null`: the runner was not run because the
 * worker does not support it). Exit zero with no tests is `no_tests`, never `passed`.
 */
export function testOutcome(runner: TestRunner, r: TestRunOutput | null): TestCounts {
  if (!r) return { outcome: 'unsupported_runner', tests: null, failed: null };
  const out = `${r.stdout}\n${r.stderr}`;
  const c = counts(runner, out);
  if (r.timedOut) return { outcome: 'timed_out', ...c };
  if (r.exitCode !== 0 && MISSING_DEPENDENCY[runner].test(out))
    return { outcome: 'missing_dependencies', ...c };
  if (r.exitCode === 0 && (c.tests === null || c.tests === 0)) return { outcome: 'no_tests', ...c };
  // Python exits 5 when discovery found nothing.
  if (r.exitCode !== 0 && c.tests === 0) return { outcome: 'no_tests', ...c };
  if (r.exitCode === 0 && (c.failed ?? 0) === 0) return { outcome: 'passed', ...c };
  return { outcome: 'failed', ...c };
}

export const TEST_OUTCOME_TEXT: Readonly<Record<TestOutcome, string>> = {
  passed: 'passed',
  failed: 'failed',
  no_tests: 'no tests ran',
  missing_dependencies: 'dependencies missing from the sandbox image',
  timed_out: 'timed out',
  unsupported_runner: 'the worker does not support this test runner',
};
