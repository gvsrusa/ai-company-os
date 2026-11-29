import { MergeCompletion, RepositoryMergeMode } from '@aicos/contracts';
import { Mono, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { setMergeModeAction } from '@/app/merge-mode-actions';
import { api } from '@/server/api';

const MODE_TEXT = {
  direct: 'completed by the platform',
  external: 'completed on GitHub',
} as const;

const ENFORCEMENT =
  'Unknown: this GitHub connection cannot read branch rules, so whether GitHub itself requires these checks on the destination is not verified.';

/**
 * One repository's merge mode (ADR-0082). `direct`: the platform merges through GitHub's API.
 * `external`: a person merges on GitHub and the platform only records a merge it observes at the
 * approved head and destination. Owners and admins switch it; open merge requests raised under
 * the other mode are revoked.
 */
export async function MergeModeControl({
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
    RepositoryMergeMode,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/merge-mode`,
    { tenantId },
  );
  if (!r.ok)
    return (
      <span className="block w-full text-muted-foreground">Merge mode could not be loaded.</span>
    );
  const m = r.data;
  const external = m.mode === 'external';
  return (
    <span className="flex w-full flex-wrap items-start gap-x-3 gap-y-2 text-muted-foreground">
      <span className="min-w-60 flex-1 break-words">
        Approved merges: <span className="text-foreground">{MODE_TEXT[m.mode]}</span>
        {external
          ? '; the platform makes no merge call and records a merge only once GitHub reports it at the approved head and destination.'
          : '.'}{' '}
        Provider-side CI enforcement: <span className="text-foreground">unknown</span>.
      </span>
      {manage && (
        <ActionForm
          id={`merge-mode-${repositoryId}`}
          action={setMergeModeAction.bind(
            null,
            tenantId,
            applicationId,
            repositoryId,
            m.version,
            external ? 'direct' : 'external',
          )}
          fields={[]}
          submit={
            <>
              {external ? 'Let the platform merge' : 'Complete merges on GitHub'}
              <span className="sr-only"> for {repositoryName}</span>
            </>
          }
          pending="Saving…"
          secondary
          confirm={{
            title: external ? 'Let the platform merge?' : 'Complete merges on GitHub?',
            description: `${
              external
                ? 'Executing an approved merge will call GitHub’s merge API after re-reading the head, destination and required checks.'
                : 'The platform will no longer merge. After approval, a person merges on GitHub and then records it here; the platform checks the head and destination GitHub reports.'
            } Open merge requests of ${repositoryName} raised under the current mode are revoked.`,
            action: external ? 'Let the platform merge' : 'Complete on GitHub',
          }}
        />
      )}
    </span>
  );
}

/**
 * How an approved merge completes (ADR-0082). In `external` mode: what exactly was approved
 * (repository, pull request, head, destination, named checks) and the link to GitHub, where a
 * person merges it. Renders the direct mode as one line.
 */
export async function MergeCompletionPanel({
  tenantId,
  requestId,
}: {
  tenantId: string;
  requestId: string;
}) {
  const r = await api(
    MergeCompletion,
    `/v1/approval-requests/${encodeURIComponent(requestId)}/merge-completion`,
    { tenantId },
  );
  const headingId = `merge-completion-${requestId}`;
  if (!r.ok)
    return (
      <p className="m-0 text-muted-foreground">
        How this merge completes could not be loaded. Reload the page to try again.
      </p>
    );
  const c = r.data;
  return (
    <section aria-labelledby={headingId} className="grid gap-2">
      <h3 id={headingId} className="m-0 text-sm font-semibold">
        Merge completion
      </h3>
      {c.state === 'stale' && (
        <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
          <StatusBadge status="failed" text="Out of date" />
          <span className="max-w-[68ch]">
            This request was raised for merges {MODE_TEXT[c.mode]}; the repository’s merges are now{' '}
            {MODE_TEXT[c.currentMode]}. It cannot be approved or completed; raise a new request.
          </span>
        </p>
      )}
      {c.mode === 'direct' ? (
        <p className="m-0 max-w-[68ch] text-muted-foreground">
          Completed by the platform: executing it re-reads the pull request and calls GitHub’s merge
          API with the approved head as a precondition.
        </p>
      ) : (
        <>
          <p className="m-0 max-w-[68ch] text-muted-foreground">
            Completed on GitHub. The platform makes no merge call. Merge the pull request on GitHub,
            then record the merge here: it is recorded only when GitHub reports it merged at the
            approved head into the approved branch.
          </p>
          <dl className="kv">
            <dt>Repository</dt>
            <dd className="break-all">
              {c.owner}/{c.repo}
            </dd>
            <dt>Pull request</dt>
            <dd>
              <a href={c.providerUrl} rel="noreferrer noopener">
                #{c.number} on GitHub
              </a>
            </dd>
            <dt>Approved head</dt>
            <dd className="break-all">
              <Mono>{c.headSha}</Mono>
            </dd>
            <dt>Destination</dt>
            <dd className="break-all">
              <code>{c.baseBranch}</code>
            </dd>
            <dt>Named checks</dt>
            <dd className="break-words">
              {c.requiredChecks.length
                ? c.requiredChecks.map((x, i) => (
                    <span key={`${x.appId ?? ''}|${x.name}`}>
                      {i > 0 && ', '}
                      {x.name} (run <Mono>{x.checkRunId}</Mono>)
                    </span>
                  ))
                : 'None required'}
            </dd>
          </dl>
        </>
      )}
      <p className="m-0 max-w-[68ch] text-muted-foreground">
        Provider-side CI enforcement: {ENFORCEMENT}
      </p>
    </section>
  );
}
