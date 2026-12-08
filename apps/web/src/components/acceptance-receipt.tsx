import Link from 'next/link';
import type { ReactNode } from 'react';
import type { z } from 'zod';
import type { AcceptanceCitationSummary, AcceptanceReceipt, AgentRun } from '@aicos/contracts';
import { Section } from './bits';
import { FocusOnHash } from './keep-in-view';
import { label, when } from './chrome';
import { personLabel, type People } from './person';

type Receipt = z.infer<typeof AcceptanceReceipt>;

const BASIS_TEXT: Record<string, string> = {
  named_reviewer: 'the named reviewer',
  reviewer: 'a member who may review work',
  sole_reviewer: 'the only member who may review work',
};

/** One line saying what kind of record this is, so nothing is inferred that was not captured. */
export function receiptSummary(
  r: Pick<Receipt, 'kind' | 'acceptedAt' | 'acceptedBy' | 'taskVersion'> & {
    reviewBasis?: Receipt['reviewBasis'];
  },
  people: People,
): string {
  const who = personLabel(r.acceptedBy, people);
  if (r.kind === 'workflow')
    return `Accepted on ${when(r.acceptedAt)} by the capability delivery workflow, acting for ${who}. No reviewer named a run or cited evidence.`;
  if (r.kind === 'historical')
    return `Accepted on ${when(r.acceptedAt)} by ${who}, before acceptance receipts were kept. Which run, evidence or pull request informed the decision was not recorded.`;
  const basis = r.reviewBasis ? `, as ${BASIS_TEXT[r.reviewBasis] ?? r.reviewBasis}` : '';
  return `Version ${r.taskVersion} accepted on ${when(r.acceptedAt)} by ${who}${basis}.`;
}

/** How the receipt's pull request was chosen (ADR-0080). */
const SELECTION_TEXT: Record<string, string> = {
  reviewed:
    'The reviewer named this pull request, and the acceptance confirmed this head and CI read were the ones they saw.',
  not_stated:
    'The latest pull request at acceptance. The acceptance did not say which pull request was reviewed.',
  unknown: 'Recorded before receipts said which pull request was reviewed.',
};

export const evidenceBasisText = (b: Receipt['evidenceBasis']) =>
  b === 'none_cited'
    ? 'None. The reviewer stated that no evidence informed the decision.'
    : b === 'not_stated'
      ? 'Not stated. The acceptance named no evidence and did not say none informed it.'
      : 'Not recorded.';

/** ADR-0105: shown for historical and workflow acceptances, and when the reviewer recorded none. */
export const NOT_ASSESSED = 'Criterion assessment not recorded.';

type Assessment = NonNullable<Receipt['criterionAssessments']>[number];
type Cited = Pick<
  Receipt['evidence'][number],
  'evidenceId' | 'evidenceType' | 'origin' | 'observedAt'
>;

/** One citation in words, with its observation time so two of one type read apart. */
const citedLabel = (e: Cited) =>
  `${label(e.evidenceType.replace(/_/g, ' '))} from ${e.origin}${e.observedAt ? `, observed ${when(e.observedAt)}` : ''}`;

/** ADR-0105: what the reviewer recorded for one criterion, naming the citations it rests on. */
export function assessmentText(a: Assessment, cited: Cited[]): string {
  if (a.assessment === 'unassessed')
    return 'Not assessed: the reviewer left this criterion unassessed.';
  const named = a.evidenceIds.map((id) => {
    const e = cited.find((x) => x.evidenceId === id);
    return e ? citedLabel(e) : 'a cited record';
  });
  return `Supported, in the reviewer's assessment, by ${named.join('; ')}.`;
}

/**
 * What exactly was accepted (ADR-0073): frozen when the task was accepted, so later evidence
 * or a CI refresh never changes it.
 */
export function AcceptanceReceiptSection({
  tenantId,
  receipt: r,
  runs,
  people,
  inspectFrom,
  focusKey,
  children,
}: {
  tenantId: string;
  receipt: Receipt;
  runs: Pick<z.infer<typeof AgentRun>, 'id' | 'agentName' | 'createdAt'>[];
  people: People;
  /** Cowork 22a: the task page URL; each recorded criterion links to its evidence reader. */
  inspectFrom?: string;
  /** Changes when the reader opens or closes, so Back refocuses the criterion it came from. */
  focusKey?: string;
  /** Cowork 22a: the open evidence reader, shown under the criteria. */
  children?: ReactNode;
}) {
  const run = r.reviewedRunId ? runs.find((x) => x.id === r.reviewedRunId) : undefined;
  const pr = r.pullRequest;
  return (
    <Section id="receipt-h" title="Acceptance receipt" className="md:col-span-2">
      <div className="px-4 py-3">
        <p className="m-0 mb-2">{receiptSummary(r, people)}</p>
        {r.kind === 'historical' && (
          <p className="m-0 mb-2 text-muted-foreground">{NOT_ASSESSED}</p>
        )}
        {r.kind !== 'historical' && (
          <dl className="kv">
            <dt>Reason</dt>
            <dd className="whitespace-pre-wrap">{r.reason}</dd>
            {r.kind === 'recorded' && (
              <>
                <dt>Run reviewed</dt>
                <dd>
                  {r.reviewedRunId ? (
                    <Link href={`/t/${tenantId}/run/${r.reviewedRunId}`}>
                      {run ? `${run.agentName}, ${when(run.createdAt)}` : 'Open the run'}
                    </Link>
                  ) : (
                    'No specific run named'
                  )}
                </dd>
              </>
            )}
            <dt>Pull request</dt>
            <dd>
              {r.pullRequestSelection === 'none_reviewed' ? (
                'None reviewed. The reviewer stated that they reviewed no pull request.'
              ) : pr ? (
                <>
                  <a href={pr.url} rel="noreferrer noopener">
                    #{pr.number}
                  </a>{' '}
                  at <span className="digest">{pr.headSha.slice(0, 12)}</span>
                  {pr.checksStatus && (
                    <>
                      , checks {pr.checksStatus}
                      {pr.checksHeadSha && pr.checksHeadSha !== pr.headSha && (
                        <> (read for an earlier commit, {pr.checksHeadSha.slice(0, 12)})</>
                      )}
                      {!pr.checksHeadSha && pr.checksStatus !== 'unknown' && (
                        <> (commit not recorded)</>
                      )}
                    </>
                  )}
                  <span className="block text-muted-foreground">
                    {SELECTION_TEXT[r.pullRequestSelection ?? 'unknown']}
                  </span>
                </>
              ) : (
                'None at acceptance'
              )}
            </dd>
            {r.acceptanceCriteria && (
              <>
                <dt>Criteria accepted</dt>
                <dd>
                  {r.acceptanceCriteria.length ? (
                    <ol className="m-0 list-decimal pl-5">
                      {r.acceptanceCriteria.map((c, i) => {
                        const a = r.criterionAssessments?.find((x) => x.position === i);
                        return (
                          <li
                            key={`${i}-${c}`}
                            id={inspectFrom ? `receipt-criterion-${i}` : undefined}
                            tabIndex={inspectFrom ? -1 : undefined}
                          >
                            {inspectFrom && (
                              <FocusOnHash key={focusKey} id={`receipt-criterion-${i}`} />
                            )}
                            {c}
                            {a && (
                              <span className="block text-muted-foreground">
                                {assessmentText(a, r.evidence)}
                              </span>
                            )}
                            {inspectFrom && r.kind === 'recorded' && (
                              <Link
                                className="block text-[13px]"
                                href={`${inspectFrom}?${new URLSearchParams({ crit: String(i), receipt: r.transitionId })}#criterion-reader`}
                              >
                                Inspect recorded evidence
                                <span className="sr-only"> for criterion {i + 1}</span>
                              </Link>
                            )}
                          </li>
                        );
                      })}
                    </ol>
                  ) : (
                    'None recorded'
                  )}
                </dd>
                {r.acceptanceCriteria.length > 0 && (
                  <>
                    <dt>Criterion assessment</dt>
                    <dd>
                      {r.criterionAssessments
                        ? "The reviewer's own record of which cited evidence informed each criterion, frozen with the acceptance. It is their judgement, not a verified result."
                        : NOT_ASSESSED}
                    </dd>
                  </>
                )}
              </>
            )}
            <dt>Evidence cited</dt>
            <dd>
              {r.evidence.length
                ? `${r.evidence.length} record${r.evidence.length === 1 ? '' : 's'}, listed below.`
                : evidenceBasisText(r.evidenceBasis)}
            </dd>
          </dl>
        )}
        {children}
      </div>
      {r.evidence.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th scope="col">Evidence</th>
                <th scope="col">Source</th>
                <th scope="col" className="max-sm:hidden">
                  Digest
                </th>
                <th scope="col" className="max-sm:hidden">
                  Observed
                </th>
              </tr>
            </thead>
            <tbody>
              {r.evidence.map((e) => (
                <tr key={e.evidenceId}>
                  <td>
                    {label(e.evidenceType.replace('_', ' '))}
                    <span className="block text-muted-foreground sm:hidden">
                      {e.observedAt
                        ? `Observed ${when(e.observedAt)}`
                        : 'Observation time not kept'}
                    </span>
                  </td>
                  <td>
                    {e.artifactUri?.startsWith('https://') ? (
                      <a href={e.artifactUri} rel="noreferrer noopener">
                        {e.origin}
                      </a>
                    ) : (
                      e.origin
                    )}
                  </td>
                  <td className="digest max-sm:hidden">
                    {e.contentSha256 ? `${e.contentSha256.slice(0, 15)}…` : 'None'}
                  </td>
                  <td className="max-sm:hidden">
                    {e.observedAt ? when(e.observedAt) : 'Not kept'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  );
}

type TraceAcceptance = {
  kind: Receipt['kind'];
  acceptedAt: string;
  acceptedBy: string;
  taskVersion: number | null;
  evidenceBasis: Receipt['evidenceBasis'];
  citedEvidenceIds: string[];
  pullRequestNumber: number | null;
  pullRequestHeadSha: string | null;
  pullRequestSelection: Receipt['pullRequestSelection'];
};

/** A requirement trace's one-line acceptance receipt of a linked task (ADR-0073). */
export function traceReceiptText(a: TraceAcceptance, people: People): string {
  if (a.kind !== 'recorded') return receiptSummary(a, people);
  const cited = a.citedEvidenceIds.length
    ? `cited ${a.citedEvidenceIds.length} evidence record${a.citedEvidenceIds.length === 1 ? '' : 's'}`
    : a.evidenceBasis === 'none_cited'
      ? 'stated that no evidence informed it'
      : 'did not say which evidence informed it';
  const at =
    a.pullRequestNumber !== null && a.pullRequestHeadSha
      ? `pull request #${a.pullRequestNumber} at ${a.pullRequestHeadSha.slice(0, 12)}`
      : null;
  const pr =
    a.pullRequestSelection === 'none_reviewed'
      ? '; reviewed no pull request'
      : !at
        ? ''
        : a.pullRequestSelection === 'reviewed'
          ? `; reviewed ${at}`
          : a.pullRequestSelection === 'not_stated'
            ? `; latest ${at} (which one was reviewed was not stated)`
            : `; ${at}`;
  return `Version ${a.taskVersion} accepted on ${when(a.acceptedAt)} by ${personLabel(a.acceptedBy, people)}, who ${cited}${pr}.`;
}

type CitationSummary = z.infer<typeof AcceptanceCitationSummary>;

/** ADR-0099: one line for a requirement's accepted tasks with reviewer-cited evidence. */
export const citedText = (s: CitationSummary) =>
  s.acceptedTasks === 0
    ? 'no accepted tasks'
    : `${s.acceptedWithCitedEvidence.toLocaleString('en-US')} of ${s.acceptedTasks.toLocaleString('en-US')} accepted with reviewer-cited evidence`;

/** ADR-0099: how the other accepted tasks were accepted, so none reads as cited. */
export function citationBreakdown(s: CitationSummary): string {
  const parts = [
    [s.acceptedNoneCited, 'stated no evidence informed it'],
    [s.acceptedNotStated, 'did not say which evidence informed it'],
    [s.acceptedByWorkflow, 'accepted by the capability delivery workflow'],
    [s.acceptedHistorical, 'accepted before receipts were kept'],
  ] as const;
  const rest = parts.filter(([c]) => c > 0).map(([c, t]) => `${c.toLocaleString('en-US')} ${t}`);
  return rest.length ? `Of the rest: ${rest.join('; ')}.` : '';
}
