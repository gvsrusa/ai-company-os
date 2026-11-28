import { Mono, StatusBadge } from '@/components/bits';

/**
 * CI status of a pull request head as last read from GitHub (ADR-0071). A read that did not
 * cover every check run is shown as partial and never as green; checks read at a commit other
 * than the head under review are named as such.
 */
type Status = 'unknown' | 'pending' | 'success' | 'failure' | 'neutral' | 'incomplete';
type Completeness = 'complete' | 'truncated' | 'unavailable';

const WORDS: Record<string, string> = {
  success: 'succeeded',
  failure: 'failed',
  pending: 'pending',
  neutral: 'neutral',
  unknown: 'not read',
  incomplete: 'incomplete',
};

/** The checks status as a badge: green only for a complete, successful read. */
export function ChecksBadge({ status }: { status: string }) {
  return (
    <StatusBadge
      status={
        status === 'success'
          ? 'succeeded'
          : status === 'failure'
            ? 'failed'
            : status === 'pending' || status === 'incomplete'
              ? 'pending'
              : 'none'
      }
      text={`Checks ${WORDS[status] ?? status}`}
    />
  );
}

const partialOutcome = (status: string) =>
  status === 'failure'
    ? 'A failure was observed; the runs not read are unknown.'
    : 'Success cannot be established.';

/** One sentence on what the last check read covered, or null when there is nothing to say. */
export function checksCoverage(read: {
  status: string;
  completeness: Completeness | null;
  runs: number;
  total?: number | null | undefined;
}): string | null {
  const n = read.runs;
  const runs = `${n} check run${n === 1 ? '' : 's'}`;
  switch (read.completeness) {
    case null:
      return read.status === 'unknown'
        ? 'Checks have not been read from GitHub yet.'
        : 'Coverage of this read was not recorded.';
    case 'complete':
      return n === 0 ? 'GitHub listed no check runs.' : `All ${runs} read.`;
    case 'truncated':
      return `Partial read: ${n} of ${read.total ?? 'more'} check runs. ${partialOutcome(read.status)}`;
    case 'unavailable':
      return `Partial read: GitHub did not return every page (${runs} read). ${partialOutcome(read.status)}`;
  }
}

/** Badge, coverage and the commit the checks were read at, compared with `headSha`. */
export function ChecksSummary({
  status,
  completeness,
  runs,
  total,
  checksHeadSha,
  headSha,
  headLabel = 'current head',
}: {
  status: Status | string;
  completeness: Completeness | null;
  runs: number;
  total?: number | null | undefined;
  checksHeadSha?: string | null | undefined;
  headSha: string;
  headLabel?: string;
}) {
  const coverage = checksCoverage({ status, completeness, runs, total });
  const elsewhere = checksHeadSha && checksHeadSha !== headSha;
  return (
    <>
      <ChecksBadge status={elsewhere ? 'unknown' : status} />
      {checksHeadSha && !elsewhere && (
        <>
          {' '}
          at <Mono>{checksHeadSha.slice(0, 12)}</Mono>
        </>
      )}
      {elsewhere ? (
        <span className="block text-muted-foreground">
          Checks were read at <Mono>{checksHeadSha.slice(0, 12)}</Mono>, not the {headLabel}{' '}
          <Mono>{headSha.slice(0, 12)}</Mono>. Refresh from GitHub.
        </span>
      ) : (
        coverage && <span className="block text-muted-foreground">{coverage}</span>
      )}
    </>
  );
}

/** The coverage recorded on a `ci_check` evidence record (ADR-0071), from its summary. */
export function ciEvidenceCoverage(summary: Record<string, unknown>): string {
  const status = typeof summary.status === 'string' ? summary.status : 'unknown';
  const head = typeof summary.headSha === 'string' ? summary.headSha.slice(0, 12) : null;
  const c = summary.completeness;
  const n = typeof summary.observedRuns === 'number' ? summary.observedRuns : null;
  const total = typeof summary.reportedTotal === 'number' ? summary.reportedTotal : null;
  const at = head ? ` at ${head}` : '';
  if (c === 'complete') return `${WORDS[status] ?? status}${at}, all ${n ?? 0} runs read`;
  if (c === 'truncated' || c === 'unavailable')
    return `${WORDS[status] ?? status}${at}, partial read (${n ?? '?'} of ${total ?? 'more'} runs)`;
  return `${WORDS[status] ?? status}${at}, coverage not recorded`;
}
