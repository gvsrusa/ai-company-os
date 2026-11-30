import { describe, expect, it } from 'vitest';
import { sandboxTestOutcome } from '@aicos/backend-native';
import { testOutcome, type TestRunner } from '@aicos/domain';

const nodeFooter =
  '# tests 3\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 1\n# duration_ms 12.18\n';
const pythonFooter = 'Ran 3 tests in 0.02s\n\nOK (skipped=1, expected failures=1)\n';
const scenarios: [TestRunner, string][] = [
  ['node_test', nodeFooter],
  ['node_test', nodeFooter.replace('# pass 1', '# pass 0')],
  ['node_test', nodeFooter.replace('# tests 3', '# tests 9007199254740992')],
  [
    'node_test',
    nodeFooter.replace('# pass 1', '# pass 0').replace('# cancelled 0', '# cancelled 1'),
  ],
  ['node_test', nodeFooter + nodeFooter],
  ['node_test', nodeFooter + 'output after footer'],
  ['node_test', 'prefix\u2028' + nodeFooter + '\ufeff'],
  ['node_test', nodeFooter + '\u0085'],
  ['node_test', "Cannot find package 'module'"],
  ['node_test', 'ERR_MODULE_NOT_FOUND for package'],
  ['python_unittest', pythonFooter],
  ['python_unittest', pythonFooter + pythonFooter],
  ['python_unittest', 'Ran 0 tests in 0.01s\n\nNO TESTS RAN\n'],
  ['python_unittest', pythonFooter.replace('OK', 'FAILED')],
  ['python_unittest', pythonFooter.replace('skipped=1', 'errors=3')],
  ['python_unittest', pythonFooter.replace('skipped=1', 'skipped=2, skipped=1')],
  ['python_unittest', 'Ran 4 tests in 1s\n\nFAILED (errors=1, unexpected successes=1)\n'],
  ['python_unittest', 'ModuleNotFoundError: No module named missing'],
];
describe('native pre-publication test reports', () => {
  it.each(scenarios)('matches runner results for %s and %j', (runner, footer) => {
    for (const exitCode of [0, 1, 5, null]) {
      for (const timedOut of [false, true]) {
        for (const stdout of [footer, '']) {
          const output = { stdout, stderr: stdout === '' ? footer : '', exitCode, timedOut };
          expect(sandboxTestOutcome(runner, output)).toEqual(testOutcome(runner, output));
        }
      }
    }
  });
  it('records a worker that does not offer the runner', () => {
    expect(sandboxTestOutcome('python_unittest', null)).toEqual(
      testOutcome('python_unittest', null),
    );
  });
});
