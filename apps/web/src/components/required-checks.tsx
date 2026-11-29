import { RepositoryCheckPolicy, RequiredChecksState } from '@aicos/contracts';
import { Mono, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { setRequiredChecksAction } from '@/app/required-checks-actions';
import { api } from '@/server/api';

/** Outcome words for one requirement, and the badge tone that carries them. */
const RESULT = {
  passed: { status: 'succeeded', text: 'Passed' },
  missing: { status: 'failed', text: 'Did not run' },
  pending: { status: 'pending', text: 'Not completed' },
  not_passed: { status: 'failed', text: 'Did not pass' },
  ambiguous: { status: 'pending', text: 'Several apps' },
  not_read: { status: 'pending', text: 'Not read' },
} as const;

const STALE: Record<string, string> = {
  policy_changed: 'the required checks of the repository changed',
  head_changed: 'the pull request was read at another head',
  run_changed: 'a newer run of a required check appeared',
  not_bound: 'the repository began requiring named checks',
};

/** Who must produce a check: the pinned app, or any one app when none is pinned. */
const producer = (c: { appSlug: string | null; appId: string | null }) =>
  c.appId ? (c.appSlug ?? `app ${c.appId}`) : 'Any one app';

/**
 * The required CI checks of a merge approval (ADR-0079): each requirement, the run it is bound
 * to and what the pull request's last read observed. Execution reads the checks again first.
 * Renders nothing when the repository requires none and nothing is bound.
 */
export async function MergeRequiredChecks({
  tenantId,
  requestId,
}: {
  tenantId: string;
  requestId: string;
}) {
  const r = await api(
    RequiredChecksState,
    `/v1/approval-requests/${encodeURIComponent(requestId)}/required-checks`,
    { tenantId },
  );
  const headingId = `required-checks-${requestId}`;
  if (!r.ok)
    return (
      <p className="m-0 text-muted-foreground">
        Required checks could not be loaded. Reload the page to try again.
      </p>
    );
  const s = r.data;
  if (s.state === 'not_required') return null;
  const head = <Mono>{s.headSha.slice(0, 12)}</Mono>;
  const badge = {
    met: { status: 'succeeded', text: 'Checks passed' },
    unmet: { status: 'pending', text: 'Checks not passed' },
    stale: { status: 'failed', text: 'Out of date' },
  }[s.state];
  const partial =
    s.readHeadSha === s.headSha && s.readCompleteness && s.readCompleteness !== 'complete';
  return (
    <section aria-labelledby={headingId} className="grid gap-2">
      <h3 id={headingId} className="m-0 text-sm font-semibold">
        Required CI checks
      </h3>
      <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusBadge status={badge.status} text={badge.text} />
        <span className="max-w-[68ch]">
          {s.state === 'met' && (
            <>
              Every required check passed at {head}. Execution reads the checks of {head} again and
              merges only if the same runs are still the newest.
            </>
          )}
          {s.state === 'stale' && (
            <>
              Since this request was raised,{' '}
              {s.staleReasons.map((x) => STALE[x] ?? x).join(' and ')}. Approval and execution are
              refused; raise a new request.
            </>
          )}
          {s.state === 'unmet' &&
            (partial ? (
              <>
                The last read of the checks at {head} was partial; success cannot be established.
                Refresh the pull request on its task, then decide.
              </>
            ) : s.readHeadSha !== s.headSha ? (
              <>The checks of {head} have not been read. Refresh the pull request on its task.</>
            ) : (
              <>Not every required check has passed at {head}.</>
            ))}
        </span>
      </p>
      {s.checks.length > 0 && (
        <Table>
          <caption className="sr-only">Required checks at {s.headSha.slice(0, 12)}</caption>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">Check</TableHead>
              <TableHead scope="col" className="max-sm:hidden">
                Produced by
              </TableHead>
              <TableHead scope="col">Result</TableHead>
              <TableHead scope="col" className="max-sm:hidden">
                Approved run
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {s.checks.map((c) => {
              const rs = RESULT[c.result];
              return (
                <TableRow key={`${c.appId ?? ''}|${c.name}`}>
                  <TableCell className="whitespace-normal break-words">
                    {c.url?.startsWith('https://') ? (
                      <a href={c.url} className="font-medium" rel="noreferrer">
                        {c.name}
                      </a>
                    ) : (
                      <span className="font-medium">{c.name}</span>
                    )}
                    <span className="block text-muted-foreground sm:hidden">{producer(c)}</span>
                  </TableCell>
                  <TableCell className="max-sm:hidden">{producer(c)}</TableCell>
                  <TableCell>
                    <StatusBadge status={rs.status} text={rs.text} />
                    {c.result === 'not_passed' && c.conclusion && (
                      <span className="block text-muted-foreground">{c.conclusion}</span>
                    )}
                  </TableCell>
                  <TableCell className="max-sm:hidden">
                    {c.boundCheckRunId ? (
                      <>
                        <Mono>{c.boundCheckRunId}</Mono>
                        {c.checkRunId && c.checkRunId !== c.boundCheckRunId && (
                          <span className="block text-muted-foreground">
                            newer run <Mono>{c.checkRunId}</Mono>
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="text-muted-foreground">Not bound</span>
                    )}
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </section>
  );
}

/**
 * One repository's required CI checks for merge (ADR-0079). Owners and admins choose them from
 * check names observed on the repository's tracked pull requests, pinned to the app reporting
 * them, so a same-name check from another app never stands in.
 */
export async function RequiredChecksControl({
  tenantId,
  applicationId,
  repositoryId,
  repositoryName,
  manage,
}: {
  tenantId: string;
  applicationId: string;
  repositoryId: string;
  repositoryName: string;
  manage: boolean;
}) {
  const r = await api(
    RepositoryCheckPolicy,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/required-checks`,
    { tenantId },
  );
  if (!r.ok)
    return (
      <span className="block w-full text-muted-foreground">
        Required checks could not be loaded.
      </span>
    );
  const p = r.data;
  const value = (c: { appId: string | null; name: string }) => `${c.appId ?? ''}|${c.name}`;
  const list = p.requiredChecks.map((c) => `${c.name} (${producer(c)})`).join(', ');
  // Observed checks, plus any required one no longer observed (so saving keeps it visible).
  const options = [
    ...p.observed.map((o) => ({
      value: value(o),
      label: `${o.name} (${o.appId ? producer(o) : 'app not reported'})`,
    })),
    ...p.requiredChecks
      .filter((c) => !p.observed.some((o) => value(o) === value(c)))
      .map((c) => ({ value: value(c), label: `${c.name} (${producer(c)}, not seen recently)` })),
  ];
  return (
    <span className="flex w-full flex-wrap items-start gap-x-3 gap-y-2 text-muted-foreground">
      <span className="min-w-60 flex-1 break-words">
        Required CI checks for merge: <span className="text-foreground">{list || 'none'}</span>
        {p.requiredChecks.length > 0 &&
          '; a merge approval binds the passing run of each at the head, and execution reads them again.'}
      </span>
      {manage &&
        (options.length ? (
          <FormOverlay
            trigger={
              <>
                Choose required checks
                <span className="sr-only"> for merges of {repositoryName}</span>
              </>
            }
            size="sm"
            title="Required CI checks"
            description={`Merges of ${repositoryName} need a complete read of the head in which each chosen check, from the app shown, completed with success. Names come from pull requests already read; refresh a pull request to see new ones.`}
          >
            <ActionForm
              id={`required-checks-${repositoryId}`}
              action={setRequiredChecksAction.bind(
                null,
                tenantId,
                applicationId,
                repositoryId,
                p.version,
              )}
              submit="Save required checks"
              pending="Saving…"
              fields={[
                {
                  kind: 'checkboxes',
                  name: 'checks',
                  label: 'Checks',
                  options,
                  defaultValues: p.requiredChecks.map(value),
                },
              ]}
            />
          </FormOverlay>
        ) : (
          <span className="min-w-60 flex-1">
            No check runs have been read for this repository yet. Refresh one of its pull requests
            to choose from its checks.
          </span>
        ))}
    </span>
  );
}
