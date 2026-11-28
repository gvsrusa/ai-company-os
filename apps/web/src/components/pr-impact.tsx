import { Fragment } from 'react';
import { PullRequestImpactCheckLatest } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { runImpactCheckAction } from '@/app/pr-impact-actions';
import { MergeEvidence } from '@/components/contract-evidence';
import {
  OUTCOME,
  pinnedText,
  VersionDetail,
  VersionLabel,
  VersionOutcome,
} from '@/components/impact-versions';
import { api } from '@/server/api';

const REASON: Record<string, string> = {
  missing: 'No spec file at this path in the head (moved or deleted).',
  too_large: 'The spec file is over 1 MB and was not read.',
  unreadable: 'GitHub refused to return the spec file.',
  unparseable: 'The spec file is not valid JSON.',
  invalid: 'The spec file is not a valid contract for this interface.',
  no_baseline: 'No version is published yet, so there is nothing to compare with.',
};

const STALE: Record<string, string> = {
  head_changed: 'the pull request head changed',
  baseline_changed: 'a newer contract version was published',
  interfaces_changed: 'interfaces with a source in this repository changed',
  consumers_changed: 'registered consumers changed',
  versions_changed: 'the versions consumers pin changed',
  versions_not_checked:
    'checks began comparing every pinned version (this one compared only the latest)',
};

/**
 * Consumer impact of one pull request (ADR-0060): the latest recorded check of its contracts
 * against the published baselines and their registered consumers, whether it still holds, and
 * a "Run check" action at the head this page shows. Provider text is shown as plain text only.
 */
export async function PullRequestImpact({
  tenantId,
  taskId,
  pullRequest,
  write,
}: {
  tenantId: string;
  taskId: string;
  pullRequest: { id: string; number: number; headSha: string; state: string };
  write: boolean;
}) {
  const r = await api(
    PullRequestImpactCheckLatest,
    `/v1/pull-requests/${encodeURIComponent(pullRequest.id)}/impact-checks/latest`,
    { tenantId },
  );
  const headingId = `impact-${pullRequest.id}`;
  const c = r.ok ? r.data.check : null;
  return (
    <section aria-labelledby={headingId} className="mt-3 grid gap-2">
      <h4 id={headingId} className="m-0 text-sm font-semibold">
        Consumer impact
      </h4>
      {!r.ok ? (
        <p className="m-0 text-muted-foreground">
          The impact check could not be loaded. Reload the page to try again.
        </p>
      ) : !c ? (
        <p className="m-0 text-muted-foreground">
          Not checked yet. A check reads each registered contract at{' '}
          <Mono>{pullRequest.headSha.slice(0, 12)}</Mono> and compares it with the published version
          and its registered consumers.
        </p>
      ) : (
        <>
          <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
            {c.compatibility ? (
              <StatusBadge
                status={OUTCOME[c.compatibility].status}
                text={OUTCOME[c.compatibility].text}
              />
            ) : (
              <StatusBadge status="none" text="Nothing to check" />
            )}
            <span>
              at <Mono>{c.headSha.slice(0, 12)}</Mono>,{' '}
              <span className="tabular-nums">{when(c.createdAt)}</span>
              {c.status === 'partial' ? '; some interfaces could not be compared' : ''}
              {c.environments.length > 0
                ? `; consumers in ${c.environments.join(', ')} may be affected`
                : ''}
              .
            </span>
          </p>
          {c.stale && (
            <p className="notice m-0" role="status">
              <strong>Out of date.</strong> Since this check{' '}
              {c.staleReasons.map((s) => STALE[s] ?? s).join(' and ')}. Run it again before relying
              on it.
            </p>
          )}
          {c.status === 'no_interfaces' ? (
            <p className="m-0 text-muted-foreground">
              No interface of this application has a source file in this repository.
            </p>
          ) : (
            <Table>
              <TableHeader className="max-sm:hidden">
                <TableRow>
                  <TableHead className="pl-0">Interface</TableHead>
                  <TableHead>Outcome</TableHead>
                  <TableHead className="hidden sm:table-cell">Registered consumers</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {c.interfaces.map((i) => (
                  <Fragment key={i.interfaceId}>
                    <TableRow className="max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1 max-sm:py-2 max-sm:[&>td]:border-0">
                      <TableCell className="pl-0 whitespace-normal max-sm:h-auto">
                        <span className="font-semibold">{i.interfaceName}</span>
                        <span className="block text-muted-foreground">
                          <Mono>{i.sourcePath}</Mono>
                          {i.versions && i.versions.length > 0
                            ? ` vs ${i.versions.length} version${i.versions.length > 1 ? 's' : ''}`
                            : i.baselineSemanticVersion
                              ? ` vs ${i.baselineSemanticVersion}`
                              : ''}
                        </span>
                        {/* Narrow screens: consumers ride under the interface. */}
                        <span className="block text-muted-foreground sm:hidden">
                          {i.versions
                            ? `${i.consumers.length} registered consumer${i.consumers.length === 1 ? '' : 's'}`
                            : i.consumers.length
                              ? i.consumers
                                  .map((x) => `${x.consumerName} (${x.environment})`)
                                  .join(', ')
                              : 'No registered consumers'}
                        </span>
                      </TableCell>
                      <TableCell className="whitespace-normal max-sm:h-auto">
                        <StatusBadge
                          status={OUTCOME[i.compatibility].status}
                          text={OUTCOME[i.compatibility].text}
                        />
                        {i.reason && (
                          <span className="mt-1 block text-muted-foreground">
                            {REASON[i.reason]}
                          </span>
                        )}
                        {/* With per-version rows, findings are listed on each version. */}
                        {!i.reason && !i.versions && i.findings.length > 0 && (
                          <ul className="m-0 mt-1 list-disc pl-5 text-muted-foreground">
                            {i.findings.slice(0, 5).map((f, n) => (
                              <li key={n}>
                                <Mono>{f.location}</Mono>: {f.message}
                              </li>
                            ))}
                            {i.findings.length > 5 && <li>{i.findings.length - 5} more</li>}
                          </ul>
                        )}
                      </TableCell>
                      <TableCell className="hidden whitespace-normal sm:table-cell">
                        {i.versions && i.consumers.length ? (
                          <span>
                            {i.consumers.length} registered consumer
                            {i.consumers.length > 1 ? 's' : ''}
                            {i.indirectConsumerCount > 0 && (
                              <span className="text-muted-foreground">
                                {' '}
                                and {i.indirectConsumerCount} reached through other assets
                              </span>
                            )}
                          </span>
                        ) : i.consumers.length ? (
                          <ul className="m-0 list-none p-0">
                            {i.consumers.map((x) => (
                              <li key={`${x.consumerApplicationId}-${x.environment}`}>
                                {x.consumerName}{' '}
                                <span className="text-muted-foreground">
                                  ({x.environment}, on {x.semanticVersion})
                                </span>
                              </li>
                            ))}
                            {i.indirectConsumerCount > 0 && (
                              <li className="text-muted-foreground">
                                and {i.indirectConsumerCount} reached through other assets
                              </li>
                            )}
                          </ul>
                        ) : (
                          <span className="text-muted-foreground">None registered</span>
                        )}
                      </TableCell>
                    </TableRow>
                    {/* One row per version compared (ADR-0066): latest, then pinned versions. */}
                    {(i.versions ?? []).map((v) => (
                      <TableRow
                        key={`${i.interfaceId}-${v.versionId}`}
                        className="max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:gap-y-1 max-sm:py-2 max-sm:[&>td]:border-0"
                      >
                        <TableCell className="pl-4 whitespace-normal max-sm:h-auto">
                          <span className="sr-only">{i.interfaceName} </span>
                          <VersionLabel v={v} />
                          <span className="block text-muted-foreground sm:hidden">
                            {pinnedText(v)}
                          </span>
                          <VersionDetail v={v} className="sm:hidden" />
                        </TableCell>
                        <TableCell className="whitespace-normal max-sm:h-auto">
                          <VersionOutcome v={v} />
                        </TableCell>
                        <TableCell className="hidden whitespace-normal sm:table-cell">
                          <span className={v.consumers.length ? '' : 'text-muted-foreground'}>
                            {pinnedText(v)}
                          </span>
                        </TableCell>
                      </TableRow>
                    ))}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          )}
          <p className="m-0 text-muted-foreground">{c.coverageNote}</p>
        </>
      )}
      {write && pullRequest.state === 'open' && (
        <ActionForm
          id={`impact-run-${pullRequest.id}`}
          action={runImpactCheckAction.bind(
            null,
            tenantId,
            taskId,
            pullRequest.id,
            pullRequest.headSha,
          )}
          fields={[]}
          submit={
            <>
              {c ? 'Run check again' : 'Run check'}
              <span className="sr-only"> for pull request #{pullRequest.number}</span>
            </>
          }
          pending="Reading contracts…"
          secondary
        />
      )}
      {pullRequest.state === 'open' && (
        <MergeEvidence
          tenantId={tenantId}
          path={`/t/${tenantId}/task/${taskId}`}
          subject={{ kind: 'pull_request', id: pullRequest.id }}
        />
      )}
    </section>
  );
}
