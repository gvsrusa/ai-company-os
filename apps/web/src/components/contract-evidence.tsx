import {
  ContractEvidence,
  PullRequestImpactCheckLatest,
  RepositoryMergePolicy,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { FormOverlay } from '@/components/overlay';
import {
  recordContractExceptionAction,
  runEvidenceCheckAction,
  setMergePolicyAction,
} from '@/app/contract-evidence-actions';
import { VersionTable } from '@/components/impact-versions';
import { api } from '@/server/api';

const STALE: Record<string, string> = {
  head_changed: 'the head changed',
  baseline_changed: 'a newer contract version was published',
  interfaces_changed: 'the checked interfaces changed',
  consumers_changed: 'registered consumers changed',
  versions_changed: 'the versions consumers pin changed',
  versions_not_checked:
    'checks began comparing every pinned version (this one compared only the latest)',
};
const RESULT: Record<string, string> = {
  breaking: 'breaking',
  potentially_breaking: 'potentially breaking',
  unknown: 'unknown',
};

/**
 * Contract evidence for a protected merge (ADR-0063): whether the repository requires it, the
 * state of the latest impact check (pull request) or of the check a merge request is bound to
 * (approval), and "Record exception" for an owner or admin when the result is not clean.
 * Renders nothing when the repository does not require evidence and nothing is bound.
 */
export async function MergeEvidence({
  tenantId,
  path,
  subject,
  headingLevel = 'h4',
  write,
}: {
  tenantId: string;
  /** The page to refresh after an action. */
  path: string;
  subject: { kind: 'pull_request'; id: string } | { kind: 'approval'; id: string };
  headingLevel?: 'h3' | 'h4';
  /** The caller may run an impact check (approval page only; the PR panel has its own). */
  write?: boolean;
}) {
  const url =
    subject.kind === 'pull_request'
      ? `/v1/pull-requests/${encodeURIComponent(subject.id)}/contract-evidence`
      : `/v1/approval-requests/${encodeURIComponent(subject.id)}/contract-evidence`;
  const r = await api(ContractEvidence, url, { tenantId });
  const H = headingLevel;
  const headingId = `evidence-${subject.id}`;
  if (!r.ok)
    return (
      <p className="m-0 text-muted-foreground">
        Contract evidence could not be loaded. Reload the page to try again.
      </p>
    );
  const e = r.data;
  if (!e.required && !(subject.kind === 'approval' && e.check)) return null;
  const c = e.check;
  const sha = c ? <Mono>{c.headSha.slice(0, 12)}</Mono> : null;
  const reasons = e.staleReasons.map((s) => STALE[s] ?? s).join(' and ');
  const bound = subject.kind === 'approval';
  // The approval page offers "Run check" at the pull request's current head.
  const latest =
    bound && write && (e.state === 'missing' || e.state === 'stale')
      ? await api(
          PullRequestImpactCheckLatest,
          `/v1/pull-requests/${encodeURIComponent(e.pullRequestId)}/impact-checks/latest`,
          { tenantId },
        )
      : null;
  const badge = {
    not_required: { status: 'none', text: 'Not required' },
    missing: { status: 'pending', text: 'Evidence missing' },
    stale: { status: 'pending', text: 'Out of date' },
    clean: { status: 'succeeded', text: 'Clean' },
    exception_required: { status: 'pending', text: 'Exception needed' },
    excepted: { status: 'succeeded', text: 'Exception recorded' },
  }[e.state];
  return (
    <section aria-labelledby={headingId} className="grid gap-2">
      <H id={headingId} className="m-0 text-sm font-semibold">
        Contract evidence for merge
      </H>
      <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusBadge status={badge.status} text={badge.text} />
        <span className="max-w-[68ch]">
          {e.state === 'not_required' && (
            <>
              This repository no longer requires contract evidence; the bound check is not
              re-checked.
            </>
          )}
          {e.state === 'missing' &&
            (bound
              ? 'This request was raised without contract evidence, and the repository now requires it. Run an impact check and raise a new request.'
              : 'This repository requires a fresh impact check before a merge can be requested. Run the check below.')}
          {e.state === 'stale' && (
            <>
              Since the check at {sha}, {reasons}.{' '}
              {bound
                ? 'Approval and execution are refused; run the check again and raise a new request.'
                : 'Run it again before asking for merge approval.'}
            </>
          )}
          {e.state === 'clean' && c && (
            <>
              {c.status === 'no_interfaces'
                ? 'Nothing to check'
                : 'Every registered contract is compatible'}{' '}
              at {sha} ({when(c.createdAt)}).
            </>
          )}
          {e.state === 'exception_required' && c && (
            <>
              The check at {sha} is {RESULT[c.compatibility ?? 'unknown']}
              {c.status === 'partial' ? ' (some interfaces could not be compared)' : ''}. An owner
              or admin must record an exception for this exact check before the merge can be
              approved or executed.
            </>
          )}
          {e.state === 'excepted' && e.exception && (
            <>
              The check at {sha} is {RESULT[e.exception.compatibility]}; an exception was recorded{' '}
              {when(e.exception.createdAt)}.
            </>
          )}
        </span>
      </p>
      {/* The bound check's per-version results (the PR panel lists the latest check's). */}
      {bound && c?.versions && c.versions.length > 0 && (
        <VersionTable
          versions={c.versions}
          caption={`Versions the check at ${c.headSha.slice(0, 12)} compared`}
        />
      )}
      {e.exception && (
        <p className="m-0 max-w-[68ch] text-muted-foreground">
          Exception reason: {e.exception.reason}
        </p>
      )}
      {(e.canRecordException || (latest?.ok && latest.data.headSha)) && (
        <div className="flex flex-wrap items-start gap-2">
          {latest?.ok && (
            <ActionForm
              id={`evidence-run-${subject.id}`}
              action={runEvidenceCheckAction.bind(
                null,
                tenantId,
                path,
                e.pullRequestId,
                latest.data.headSha,
              )}
              fields={[]}
              submit={
                <>
                  Run check
                  <span className="sr-only"> at {latest.data.headSha.slice(0, 12)}</span>
                </>
              }
              pending="Reading contracts…"
              secondary
            />
          )}
          {e.canRecordException && c && (
            <FormOverlay
              trigger="Record exception"
              size="sm"
              title="Record a contract exception"
              description={`Accepts the ${RESULT[c.compatibility ?? 'unknown']} result of the check at ${c.headSha.slice(0, 12)} for this merge. It is recorded with your name and reason, separately from the approval, and does not carry over to a new check.`}
            >
              <ActionForm
                id={`evidence-exception-${subject.id}`}
                action={recordContractExceptionAction.bind(
                  null,
                  tenantId,
                  path,
                  e.pullRequestId,
                  c.id,
                )}
                submit="Record exception"
                pending="Recording…"
                fields={[
                  {
                    kind: 'textarea',
                    name: 'reason',
                    label: 'Reason',
                    help: 'Why merging is acceptable despite this result, e.g. how consumers are covered.',
                    required: true,
                    maxLength: 2000,
                  },
                ]}
              />
            </FormOverlay>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * One repository's "require contract evidence for merge" setting (ADR-0063). Owners and admins
 * switch it; it can only be turned on when an interface's contract source is in the repository.
 */
export async function MergePolicyControl({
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
    RepositoryMergePolicy,
    `/v1/repositories/${encodeURIComponent(repositoryId)}/merge-policy`,
    { tenantId },
  );
  if (!r.ok)
    return (
      <span className="block w-full text-muted-foreground">Merge policy could not be loaded.</span>
    );
  const p = r.data;
  const on = p.requireContractEvidence;
  return (
    <span className="flex w-full flex-wrap items-start gap-x-3 gap-y-2 text-muted-foreground">
      <span className="min-w-60 flex-1">
        Contract evidence for merge:{' '}
        <span className="text-foreground">{on ? 'required' : 'not required'}</span>
        {p.registeredContracts === 0
          ? ' (no interface has its contract source in this repository)'
          : on
            ? `; a merge approval binds a fresh impact check of ${p.registeredContracts} registered contract${p.registeredContracts > 1 ? 's' : ''}.`
            : ''}
      </span>
      {manage && (on || p.registeredContracts > 0) && (
        <ActionForm
          id={`merge-policy-${repositoryId}`}
          action={setMergePolicyAction.bind(
            null,
            tenantId,
            applicationId,
            repositoryId,
            p.version,
            !on,
          )}
          fields={[]}
          submit={
            <>
              {on ? 'Stop requiring evidence' : 'Require contract evidence'}
              <span className="sr-only"> for merges of {repositoryName}</span>
            </>
          }
          pending="Saving…"
          secondary
          {...(on
            ? {
                confirm: {
                  title: 'Stop requiring contract evidence?',
                  description:
                    'Merge approvals of this repository will no longer bind or re-check an impact check.',
                  action: 'Stop requiring',
                },
              }
            : {})}
        />
      )}
    </span>
  );
}
