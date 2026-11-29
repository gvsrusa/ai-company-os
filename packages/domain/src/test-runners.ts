/**
 * Repository test runners (ADR-0074). A repository's test profile names one runner; the runner
 * is a fixed command in a pinned, offline sandbox image. Nobody supplies a command line: an
 * owner or admin picks a runner and a timeout, and the worker runs exactly the runner's command.
 *
 * The report is computed from the sandbox output by the platform (and by a private pool for its
 * own draft decision), never taken from what a pool claims. A run passes only when the runner
 * printed a complete, internally consistent summary, at least one test passed outright (not
 * skipped, TODO or an expected failure), nothing failed and nothing timed out.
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
  'all_skipped',
  'unreadable_report',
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

/** What the runner's summary says; every count is null when there is no complete summary. */
export interface TestSummaryCounts {
  /** Tests the runner reported running (skipped, TODO and expected failures included). */
  tests: number | null;
  /** Failed (and errored, cancelled, unexpectedly succeeding) tests. */
  failed: number | null;
  /** Ordinary passes: neither skipped, TODO, nor an expected failure. */
  passing: number | null;
  skipped: number | null;
  /** Node.js TODO tests (null for Python, which has none). */
  todo: number | null;
  /** Python expected failures (null for Node.js, which has none). */
  expectedFailures: number | null;
}

export interface TestCounts extends TestSummaryCounts {
  outcome: TestOutcome;
}

const NO_SUMMARY: TestSummaryCounts = {
  tests: null,
  failed: null,
  passing: null,
  skipped: null,
  todo: null,
  expectedFailures: null,
};

/** The stream's single footer, when it is the last thing printed (trailing whitespace aside). */
function onlyFooter(stream: string, footer: RegExp): RegExpMatchArray | null {
  const all = [...stream.matchAll(footer)];
  const m = all.length === 1 ? all[0] : undefined;
  return m && stream.slice(m.index + m[0].length).trim() === '' ? m : null;
}

/** A count from a footer group (NaN when absent or too large, which no check accepts). */
const count = (m: RegExpMatchArray, group: number): number => {
  const n = Number(m[group] ?? NaN);
  return Number.isSafeInteger(n) ? n : NaN;
};

/** A complete summary: the counts every runner reports, plus the ones only some do. */
interface Summary extends TestSummaryCounts {
  tests: number;
  failed: number;
  passing: number;
  skipped: number;
}

/**
 * The node:test TAP footer, as the pinned Node.js 22 image prints it: eight lines in a fixed
 * order, ending with the duration. A missing or reordered line (a truncated log, a footer cut at
 * the sandbox's output cap) or counts that do not add up to `tests` is no summary.
 */
const NODE_FOOTER =
  /^# tests (\d+)\n# suites (\d+)\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms \d+(?:\.\d+)?\n/gm;

function nodeSummary(stdout: string): Summary | null {
  const m = onlyFooter(stdout, NODE_FOOTER);
  if (!m) return null;
  const tests = count(m, 1);
  const pass = count(m, 3);
  const fail = count(m, 4);
  const cancelled = count(m, 5);
  const skipped = count(m, 6);
  const todo = count(m, 7);
  // NaN never equals anything, so an unreadable count fails this check too.
  if (!(pass + fail + cancelled + skipped + todo === tests)) return null;
  return {
    tests,
    failed: fail + cancelled,
    passing: pass,
    skipped,
    todo,
    expectedFailures: null,
  };
}

/**
 * The unittest footer: `Ran N tests in Xs`, a blank line, then `OK`, `FAILED` or `NO TESTS RAN`
 * with an optional parenthesised list of the five counts unittest reports. Anything else in the
 * list, a status that contradicts the counts, or counts beyond N is no summary.
 */
const PY_FOOTER =
  /^Ran (\d+) tests? in \d+(?:\.\d+)?s\n\n(OK|FAILED|NO TESTS RAN)(?: \(([^)\n]*)\))?\n/gm;
const PY_KEYS = [
  'failures',
  'errors',
  'skipped',
  'expected failures',
  'unexpected successes',
] as const;

function pythonSummary(stderr: string): Summary | null {
  const m = onlyFooter(stderr, PY_FOOTER);
  if (!m) return null;
  const tests = count(m, 1);
  if (Number.isNaN(tests)) return null;
  const n: Record<(typeof PY_KEYS)[number], number> = {
    failures: 0,
    errors: 0,
    skipped: 0,
    'expected failures': 0,
    'unexpected successes': 0,
  };
  if (m[3] !== undefined) {
    for (const part of m[3].split(', ')) {
      const kv = /^([a-z ]+)=(\d+)$/.exec(part);
      const key = PY_KEYS.find((k) => k === kv?.[1]);
      const v = kv ? count(kv, 2) : NaN;
      if (!key || Number.isNaN(v)) return null;
      n[key] = v;
    }
  }
  const failed = n.failures + n.errors + n['unexpected successes'];
  const passing = tests - failed - n.skipped - n['expected failures'];
  if (passing < 0) return null;
  const status = m[2];
  if (status === 'FAILED' ? failed === 0 : failed > 0) return null;
  if (status === 'NO TESTS RAN' && tests !== 0) return null;
  if (status === 'OK' && tests === 0 && n.skipped === 0) return null;
  return {
    tests,
    failed,
    passing,
    skipped: n.skipped,
    todo: null,
    expectedFailures: n['expected failures'],
  };
}

/**
 * The runner's complete, internally consistent summary, or null when there is none. It is read
 * from the stream the runner prints it on (node:test's TAP on stdout, unittest on stderr), must be
 * the only footer there and must end that stream, so text a test prints (before the runner's
 * footer, or after it from an exit hook) cannot stand in for it.
 */
export function testSummary(
  runner: TestRunner,
  r: Pick<TestRunOutput, 'stdout' | 'stderr'>,
): Summary | null {
  return runner === 'node_test' ? nodeSummary(r.stdout) : pythonSummary(r.stderr);
}

const MISSING_DEPENDENCY: Record<TestRunner, RegExp> = {
  // A bare package (not a relative file) the image does not hold.
  node_test: /Cannot find package '[^']+'|ERR_MODULE_NOT_FOUND[^\n]*package/,
  python_unittest: /ModuleNotFoundError: No module named /,
};

/**
 * The outcome of one sandboxed run of a runner (`null`: the runner was not run because the
 * worker does not support it). `passed` needs exit zero, a complete and consistent summary, no
 * failures and at least one ordinary pass: zero tests is `no_tests`; only skipped, TODO or
 * expected-failure tests is `all_skipped`; exit zero without a readable summary is
 * `unreadable_report`. None of them is ever `passed`.
 */
export function testOutcome(runner: TestRunner, r: TestRunOutput | null): TestCounts {
  if (!r) return { outcome: 'unsupported_runner', ...NO_SUMMARY };
  const out = `${r.stdout}\n${r.stderr}`;
  const summary = testSummary(runner, r);
  const c = summary ?? NO_SUMMARY;
  if (r.timedOut) return { outcome: 'timed_out', ...c };
  if (r.exitCode !== 0) {
    if (MISSING_DEPENDENCY[runner].test(out)) return { outcome: 'missing_dependencies', ...c };
    // Python exits 5 when discovery found nothing.
    if (summary?.tests === 0) return { outcome: 'no_tests', ...c };
    return { outcome: 'failed', ...c };
  }
  if (!summary) return { outcome: 'unreadable_report', ...c };
  if (summary.failed > 0) return { outcome: 'failed', ...c };
  if (summary.tests === 0) return { outcome: 'no_tests', ...c };
  if (summary.passing === 0) return { outcome: 'all_skipped', ...c };
  return { outcome: 'passed', ...c };
}

export const TEST_OUTCOME_TEXT: Readonly<Record<TestOutcome, string>> = {
  passed: 'passed',
  failed: 'failed',
  no_tests: 'no tests ran',
  all_skipped: 'no test passed: every test was skipped, TODO or an expected failure',
  unreadable_report: "the runner's summary was missing, incomplete or inconsistent",
  missing_dependencies: 'dependencies missing from the sandbox image',
  timed_out: 'timed out',
  unsupported_runner: 'the worker does not support this test runner',
};
