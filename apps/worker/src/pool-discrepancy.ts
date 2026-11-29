/**
 * A pool's pull request opened ready for review (not a draft) although the platform's own
 * re-parse of its test output did not pass: the discrepancy to record, else null.
 */
export function poolReadyDespiteTests(
  report: { passed: boolean; outcome: string },
  draft: boolean,
): string | null {
  if (report.passed || draft) return null;
  return `The private worker opened this pull request ready for review, but the platform's test report is ${report.outcome.replace(/_/g, ' ')}: the tests did not pass. Treat it as a draft.`;
}
