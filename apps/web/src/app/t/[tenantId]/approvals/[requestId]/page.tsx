import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';
import {
  ApprovalList,
  ApprovalRequest,
  DeploymentLiveRelease,
  PullRequest,
} from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge, Strip } from '@/components/bits';
import { shortDigest } from '@/components/catalog-bits';
import { ActionForm } from '@/components/action-form';
import { personLabel } from '@/components/person';
import { ApprovalQueue } from '@/components/approvals';
import {
  decideApprovalAction,
  executeApprovalAction,
  revokeApprovalAction,
} from '@/app/approval-actions';
import { FormOverlay } from '@/components/overlay';
import { MergeEvidence } from '@/components/contract-evidence';
import { MergeRequiredChecks } from '@/components/required-checks';
import { MergeCompletionPanel } from '@/components/merge-mode';
import { ChecksSummary } from '@/components/ci-checks';
import { api } from '@/server/api';
import { canManageCompanies, loadPeople, loadTenant, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2): the request's title; the root layout appends the product name. */
export async function generateMetadata({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}): Promise<Metadata> {
  const { tenantId, requestId } = await params;
  // ponytail: a second read of the request per request; share it with the page if it shows up
  // in timings.
  const r = await api(ApprovalRequest, `/v1/approval-requests/${encodeURIComponent(requestId)}`, {
    tenantId,
  });
  return { title: r.ok ? r.data.title : 'Approval request' };
}

export const dynamic = 'force-dynamic';

/** Lower is more senior; an approver role admits itself and every role above it. */
const RANK: Record<string, number> = { owner: 0, admin: 1, member: 2 };

/** "artifactDigest" → "Artifact digest". */
const humanize = (k: string) => {
  const words = k
    .replace(/([A-Z])/g, ' $1')
    .replace(/_/g, ' ')
    .toLowerCase();
  return `${words[0]?.toUpperCase() ?? ''}${words.slice(1)}`;
};
const show = (v: unknown) =>
  v === null || v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v);

/** Any record as labelled facts, for actions without a dedicated rendering. */
function Facts({ value }: { value: Record<string, unknown> }) {
  return (
    <dl className="kv">
      {Object.entries(value).map(([k, v]) => (
        <div key={k} style={{ display: 'contents' }}>
          <dt>{humanize(k)}</dt>
          <dd className="break-all">{show(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The exact record as stored, for people who need to compare digests or ids. */
function Technical({ value }: { value: Record<string, unknown> }) {
  return (
    <details className="mt-1.5">
      <summary className="cursor-pointer text-muted-foreground">Technical details</summary>
      <pre className="m-0 mt-1.5 overflow-x-auto text-xs whitespace-pre-wrap break-all">
        {JSON.stringify(value, null, 2)}
      </pre>
    </details>
  );
}

type ReplacedRelease = {
  deploymentId: string;
  revision: string;
  /** ADR-0087: the replaced release's artifact (absent on older approvals). */
  artifactDigest?: string;
  buildId?: string;
};
const digestOf = (v: unknown) =>
  typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v) ? v : null;
const short = (sha: string) => sha.slice(0, 12);

/** A release in a promotion's transition: its revision, linked to the deployment. */
function ReleaseRef({
  tenantId,
  release,
}: {
  tenantId: string;
  release: { deploymentId: string; revision: string } | null;
}) {
  return release ? (
    <Link href={`/t/${tenantId}/d/${release.deploymentId}`}>
      <Mono>{short(release.revision)}</Mono>
    </Link>
  ) : (
    <span className="text-muted-foreground">nothing live</span>
  );
}

/** One gated high-risk action (ADR-0033): its exact target, the decisions, and execution. */
export default async function ApprovalRequestPage({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}) {
  const { tenantId, requestId } = await params;
  const [tenant, r, people, queue] = await Promise.all([
    loadTenant(tenantId),
    api(ApprovalRequest, `/v1/approval-requests/${encodeURIComponent(requestId)}`, {
      tenantId,
    }).then(must),
    loadPeople(tenantId),
    // The queue beside the record (ADR-0212); the record still renders if it cannot load.
    api(ApprovalList, `/v1/tenants/${encodeURIComponent(tenantId)}/approvals`, { tenantId }),
  ]);
  const t = r.target as Record<string, unknown>;
  const requester =
    r.requestedBy.type === 'agent'
      ? 'An AI employee, from an agent run'
      : personLabel(r.requestedBy.id, people);
  // Can anyone but the requester still give the approvals this request needs? Members, roles and
  // decisions are all on the page; the API stays the authority on who may decide.
  const mine = r.requestedBy.type === 'human' && r.requestedBy.id === people.me.id;
  const decided = new Set(
    r.decisions.filter((d) => d.policyVersion === r.policy.version).map((d) => d.actorId),
  );
  const approvers = people.members.filter(
    (m) =>
      m.state === 'active' &&
      m.userId !== r.requestedBy.id &&
      !decided.has(m.userId) &&
      (RANK[m.role] ?? 9) <= (RANK[r.policy.approverRole] ?? 0),
  ).length;
  const needed = r.policy.requiredApprovals - r.approvals;
  // When the API offers a sole-approver decision, the request is not stuck.
  const stuck = mine && r.status === 'pending' && needed > approvers && !r.decideAsSoleApprover;
  const invitee = r.policy.approverRole === 'owner' ? 'another owner' : 'an admin';
  const promote = r.action === 'deployment.promote' && typeof t.deploymentId === 'string';
  // ADR-0071: the CI status a merge approver sees is that of the approved head, with coverage.
  const mergePr =
    r.action === 'pull_request.merge' && typeof t.pullRequestId === 'string'
      ? await api(PullRequest, `/v1/pull-requests/${encodeURIComponent(t.pullRequestId)}`, {
          tenantId,
        })
      : null;
  // ADR-0084: the release a promotion replaces, as bound at request time and as live now.
  const liveRelease = promote
    ? await api(
        DeploymentLiveRelease,
        `/v1/deployments/${encodeURIComponent(String(t.deploymentId))}/live-release`,
        { tenantId },
      )
    : null;
  const replaces = promote && 'replaces' in t ? (t.replaces as ReplacedRelease | null) : undefined;
  const liveNow = liveRelease?.ok ? liveRelease.data.live : undefined;
  const open = r.status === 'pending' || r.status === 'approved';
  const legacy = promote && replaces === undefined && t.environment === 'production';
  const drifted =
    open &&
    liveNow !== undefined &&
    (legacy ||
      (replaces !== undefined &&
        (replaces?.deploymentId ?? null) !== (liveNow?.deploymentId ?? null)));
  const result = r.execution?.result ?? null;
  // ADR-0082: a merge approved for completion on GitHub is recorded, never merged, here.
  const external =
    r.action === 'pull_request.merge' &&
    typeof t.mergeMode === 'object' &&
    t.mergeMode !== null &&
    (t.mergeMode as Record<string, unknown>).mode === 'external';
  const reported =
    result && result.completedOn === 'github' && typeof result.github === 'object'
      ? (result.github as Record<string, unknown>)
      : null;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/approvals`}>Approvals</Link> › <span>{r.title}</span>
      </nav>
      <div className="grid gap-8 min-[960px]:grid-cols-[minmax(15rem,18rem)_minmax(0,1fr)]">
        {queue.ok && (
          <ApprovalQueue tenantId={tenantId} items={queue.data.items} currentId={r.id} />
        )}
        <div className="min-w-0">
          <PageHead
            title={promote ? `Promote to ${show(t.environment)}` : r.title}
            reading={promote ? short(show(t.revision)) : undefined}
            actions={
              r.canRevoke && (
                <FormOverlay
                  trigger="Revoke request"
                  title="Revoke this request?"
                  description={
                    r.status === 'approved'
                      ? 'The approval is withdrawn and the action can no longer be executed. If someone is executing it right now, their execution finishes first and nothing is revoked. To do it later, raise a new request.'
                      : 'The request closes before anyone executes it. To do it later, raise a new request.'
                  }
                >
                  <ActionForm
                    id="revoke"
                    action={revokeApprovalAction.bind(null, tenantId, r.id, r.version)}
                    submit="Revoke request"
                    pending="Revoking…"
                    destructive
                    fields={[
                      {
                        kind: 'textarea',
                        name: 'reason',
                        label: 'Reason',
                        help: 'Recorded on the request and in the audit trail.',
                        maxLength: 2000,
                      },
                    ]}
                  />
                </FormOverlay>
              )
            }
          />

          <Strip
            label="Request summary"
            bays={[
              { label: 'State', value: <StatusBadge status={r.status} /> },
              {
                label: 'Approvals',
                value: `${r.approvals} of ${r.policy.requiredApprovals}`,
                mono: true,
              },
              {
                label: 'Requested by',
                value:
                  r.requestedBy.type === 'agent' ? (
                    <span className="text-agent">AI employee</span>
                  ) : (
                    requester
                  ),
              },
              { label: 'Action', value: r.action, mono: true },
              { label: 'Expires', value: when(r.expiresAt) },
              {
                label: 'Version',
                value: (
                  <span title="Record version. Decisions must start from the latest version.">
                    v{r.version}
                  </span>
                ),
                mono: true,
              },
            ]}
          />

          {stuck && (
            <section
              aria-labelledby="stuck-h"
              className="mb-5 grid gap-1 rounded-lg border bg-warning/5 p-4"
            >
              <h2 id="stuck-h" className="m-0 flex items-start gap-1.5 text-sm font-medium">
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                {approvers === 0
                  ? 'No one else in this organization can approve this yet'
                  : `Needs ${needed} approval${needed > 1 ? 's' : ''} from people other than you; only ${approvers} can give one`}
              </h2>
              <p className="m-0 max-w-[68ch] text-muted-foreground">
                You can’t approve a request you raised. It needs an {r.policy.approverRole} or
                higher other than you.{' '}
                {canManageCompanies(tenant.role) ? (
                  <>
                    <Link href={`/t/${tenantId}#people-h`}>Invite {invitee}</Link>
                    {approvers === 0 && (
                      <>
                        , or if you work alone, allow a sole approver in the company’s{' '}
                        <Link href={`/t/${tenantId}/c/${r.companyId}/agents?tab=approvals`}>
                          approval policies
                        </Link>
                      </>
                    )}
                    .
                  </>
                ) : (
                  <>
                    Ask an owner or admin to{' '}
                    <Link href={`/t/${tenantId}#people-h`}>invite {invitee}</Link>.
                  </>
                )}
              </p>
            </section>
          )}

          {drifted && (
            <section
              aria-labelledby="drift-h"
              className="mb-5 grid gap-1 rounded-lg border bg-warning/5 p-4"
            >
              <h2 id="drift-h" className="m-0 flex items-start gap-1.5 text-sm font-medium">
                <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                {legacy
                  ? 'This approval does not name the release it replaces'
                  : `What is live in ${show(t.environment)} changed after this was requested`}
              </h2>
              <p className="m-0 max-w-[68ch] text-muted-foreground">
                {legacy ? (
                  <>It was requested before production approvals named the release they replace. </>
                ) : (
                  <>
                    It reviewed <ReleaseRef tenantId={tenantId} release={replaces ?? null} /> →{' '}
                    <Mono>{short(show(t.revision))}</Mono>; now{' '}
                    <ReleaseRef tenantId={tenantId} release={liveNow ?? null} /> is live.{' '}
                  </>
                )}
                Approving or executing it is refused and nothing changes. Request a new approval
                from the <Link href={`/t/${tenantId}/d/${show(t.deploymentId)}`}>deployment</Link>{' '}
                to review <ReleaseRef tenantId={tenantId} release={liveNow ?? null} /> →{' '}
                <Mono>{short(show(t.revision))}</Mono>.
              </p>
            </section>
          )}

          {r.canDecide && (
            <section
              aria-labelledby="decide-h"
              className="mb-5 grid gap-3 rounded-lg border border-primary bg-card p-4"
            >
              <div>
                <h2 id="decide-h" className="m-0 text-sm font-medium">
                  {r.decideAsSoleApprover
                    ? 'You can decide your own request as the sole approver'
                    : 'This request is waiting for your decision'}
                </h2>
                <p className="m-0 max-w-[68ch] text-muted-foreground">
                  {r.decideAsSoleApprover
                    ? 'Nobody else in this organization holds the approver role, and the company’s policy allows it. Your decision is marked “sole approver” on this request and in the audit trail. '
                    : ''}
                  The approval binds the exact target shown below. The decision and its reason are
                  recorded on this request.
                </p>
              </div>
              <div className="max-w-xl">
                <ActionForm
                  id="decide"
                  action={decideApprovalAction.bind(null, tenantId, r.id, r.version)}
                  submit="Record decision"
                  pending="Recording…"
                  fields={[
                    {
                      kind: 'select',
                      name: 'decision',
                      label: 'Decision',
                      options: [
                        { value: 'approve', label: 'Approve' },
                        { value: 'reject', label: 'Reject' },
                      ],
                    },
                    { kind: 'textarea', name: 'reason', label: 'Reason', maxLength: 2000 },
                  ]}
                />
              </div>
            </section>
          )}

          <div className="grid gap-5 md:grid-cols-2">
            <Section id="request-h" title="Request" className="md:col-span-2">
              <dl className="kv px-4 pt-3">
                <dt>Policy</dt>
                <dd>
                  {r.policy.requiredApprovals} distinct approval
                  {r.policy.requiredApprovals > 1 ? 's' : ''} by an {r.policy.approverRole} or
                  higher (policy version {r.policy.version}). Approved so far: {r.approvals}.
                </dd>
                <dt>Target</dt>
                <dd>
                  {r.action === 'pull_request.merge' ? (
                    <>
                      <a
                        href={`https://github.com/${String(t.owner)}/${String(t.repo)}/pull/${String(t.number)}`}
                        rel="noreferrer noopener"
                      >
                        {String(t.owner)}/{String(t.repo)}#{String(t.number)}
                      </a>{' '}
                      at{' '}
                      <span className="break-all">
                        <Mono>{String(t.headSha)}</Mono>
                      </span>{' '}
                      into <code>{String(t.baseBranch)}</code>
                    </>
                  ) : promote ? (
                    <>
                      Revision <Mono>{show(t.revision).slice(0, 12)}</Mono> → {show(t.environment)}{' '}
                      (<Link href={`/t/${tenantId}/d/${show(t.deploymentId)}`}>deployment</Link>
                      {typeof t.applicationId === 'string' && (
                        <>
                          , <Link href={`/t/${tenantId}/a/${t.applicationId}`}>application</Link>
                        </>
                      )}
                      )
                      <Technical value={t} />
                    </>
                  ) : (
                    <>
                      <Facts value={t} />
                      <Technical value={t} />
                    </>
                  )}
                </dd>
                {promote && digestOf(t.artifactDigest) && (
                  <>
                    <dt>Artifact</dt>
                    <dd>
                      <Mono>{shortDigest(digestOf(t.artifactDigest) as string)}</Mono>
                      {typeof t.buildId === 'string' && (
                        <>
                          {' '}
                          from build <Mono>{t.buildId.slice(0, 8)}</Mono>
                        </>
                      )}
                      {typeof t.artifactId === 'string' && (
                        <span className="block text-muted-foreground">
                          Covers exactly this recorded artifact: another build, even of the same
                          revision and digest, needs a new approval.
                        </span>
                      )}
                    </dd>
                  </>
                )}
                {promote && replaces !== undefined && (
                  <>
                    <dt>Release change</dt>
                    <dd>
                      <ReleaseRef tenantId={tenantId} release={replaces} />
                      {replaces?.artifactDigest && (
                        <>
                          {' '}
                          (<Mono>{shortDigest(replaces.artifactDigest)}</Mono>
                          {replaces.buildId ? (
                            <>
                              , build <Mono>{replaces.buildId.slice(0, 8)}</Mono>
                            </>
                          ) : null}
                          )
                        </>
                      )}{' '}
                      → <Mono>{short(show(t.revision))}</Mono>
                      {replaces?.artifactDigest && digestOf(t.artifactDigest) && (
                        <>
                          {' '}
                          (<Mono>{shortDigest(digestOf(t.artifactDigest) as string)}</Mono>
                          {typeof t.buildId === 'string' && (
                            <>
                              , build <Mono>{t.buildId.slice(0, 8)}</Mono>
                            </>
                          )}
                          )
                        </>
                      )}
                      {replaces && replaces.revision === t.revision && (
                        <span className="block text-muted-foreground">
                          Same revision, another artifact: compare the digests and builds.
                        </span>
                      )}
                      {replaces === null && (
                        <span className="text-muted-foreground"> (first launch)</span>
                      )}
                      <span className="block text-muted-foreground">
                        Bound when requested: if another release goes live in {show(t.environment)}{' '}
                        first, this approval no longer applies.
                      </span>
                    </dd>
                  </>
                )}
                {promote && open && liveRelease && !liveRelease.ok && (
                  <>
                    <dt>Live now</dt>
                    <dd className="text-muted-foreground">
                      What is live could not be loaded; execution checks it again.
                    </dd>
                  </>
                )}
                {mergePr && (
                  <>
                    <dt>CI checks</dt>
                    <dd>
                      {mergePr.ok ? (
                        <>
                          <ChecksSummary
                            status={mergePr.data.checksStatus}
                            completeness={mergePr.data.checksCompleteness}
                            runs={mergePr.data.checks.length}
                            total={mergePr.data.checksTotal}
                            checksHeadSha={mergePr.data.checksHeadSha}
                            headSha={String(t.headSha)}
                            headLabel="approved head"
                          />
                          <span className="block text-muted-foreground">
                            Read from GitHub {when(mergePr.data.observedAt)}.
                          </span>
                        </>
                      ) : (
                        <span className="text-muted-foreground">
                          The pull request’s checks could not be loaded.
                        </span>
                      )}
                    </dd>
                  </>
                )}
                <dt>Target digest</dt>
                <dd className="break-all">
                  <Mono>{r.targetDigest}</Mono>
                </dd>
              </dl>
              <p className="m-0 max-w-[68ch] px-4 py-3 text-muted-foreground">
                The approval binds this exact target. If it changes before execution (for example a
                new commit on the pull request), execution is refused and a new request is needed.
                You don’t decide a request you raised, or one raised by an agent run you started,
                unless the company allows a sole approver and nobody else holds the approver role.
              </p>
              {r.action === 'pull_request.merge' && (
                <div className="border-t px-4 py-3">
                  <MergeEvidence
                    tenantId={tenantId}
                    path={`/t/${tenantId}/approvals/${r.id}`}
                    subject={{ kind: 'approval', id: r.id }}
                    headingLevel="h3"
                    write={tenant.role !== 'auditor'}
                  />
                </div>
              )}
              {r.action === 'pull_request.merge' && (
                <div className="border-t px-4 py-3 empty:hidden">
                  <MergeRequiredChecks tenantId={tenantId} requestId={r.id} />
                </div>
              )}
              {r.action === 'pull_request.merge' && (
                <div className="border-t px-4 py-3">
                  <MergeCompletionPanel tenantId={tenantId} requestId={r.id} />
                </div>
              )}
            </Section>

            {/* Trail (ADR-0212): the request, every decision and the outcome, in order. */}
            <Section
              id="trail-h"
              title="Trail"
              count={r.decisions.length + 1}
              className="md:col-span-2"
            >
              <ol className="m-0 grid list-none gap-0 p-0">
                <li className="grid gap-x-4 gap-y-0.5 border-b px-4 py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)]">
                  <span className="font-mono text-xs leading-5 text-muted-foreground tabular-nums">
                    {when(r.createdAt)}
                  </span>
                  <span>
                    <span
                      className={`font-medium ${r.requestedBy.type === 'agent' ? 'text-agent' : 'text-person'}`}
                    >
                      {requester}
                    </span>
                    {r.runId && (
                      <>
                        {' '}
                        (<Link href={`/t/${tenantId}/run/${r.runId}`}>run</Link>)
                      </>
                    )}{' '}
                    requested it: {r.reason}
                  </span>
                </li>
                {r.decisions.length === 0 ? (
                  <li className="border-b px-4 py-2.5 text-muted-foreground">No decisions yet.</li>
                ) : (
                  r.decisions.map((d) => (
                    <li
                      key={d.id}
                      className="grid gap-x-4 gap-y-0.5 border-b px-4 py-2.5 sm:grid-cols-[11rem_minmax(0,1fr)]"
                    >
                      <span className="font-mono text-xs leading-5 text-muted-foreground tabular-nums">
                        {when(d.createdAt)}
                      </span>
                      <span>
                        <span className="font-medium text-person">
                          {personLabel(d.actorId, people)}
                        </span>{' '}
                        {d.decision}
                        {d.soleApprover && ' as the sole approver'}: {d.reason}
                        {d.policyVersion !== r.policy.version &&
                          ' (under an earlier policy; not counted)'}
                      </span>
                    </li>
                  ))
                )}
              </ol>
              <h3 id="exec-h" className="m-0 px-4 pt-3 text-sm leading-5 font-medium">
                Outcome
              </h3>
              {r.revocation ? (
                <dl className="kv px-4 py-3">
                  <dt>Revoked by</dt>
                  <dd>
                    {personLabel(r.revocation.by, people)}, {when(r.revocation.at)}
                  </dd>
                  <dt>Reason</dt>
                  <dd>{r.revocation.reason}</dd>
                  <dt>Result</dt>
                  <dd>Not executed. Raise a new request to do this later.</dd>
                </dl>
              ) : r.execution ? (
                <dl className="kv px-4 py-3">
                  <dt>Attempted by</dt>
                  <dd>
                    {personLabel(r.execution.by, people)}, {when(r.execution.at)}
                  </dd>
                  {r.execution.error ? (
                    <>
                      <dt>Error</dt>
                      <dd>{r.execution.error}</dd>
                    </>
                  ) : (
                    <>
                      <dt>Result</dt>
                      <dd>
                        {!result ? (
                          'Done.'
                        ) : reported ? (
                          <dl className="kv">
                            <dt>Approved by</dt>
                            <dd>
                              {Array.isArray(result.approvedBy) && result.approvedBy.length
                                ? result.approvedBy
                                    .map((id) => personLabel(String(id), people))
                                    .join(', ')
                                : '—'}
                            </dd>
                            <dt>GitHub reported</dt>
                            <dd className="break-words">
                              Merged{reported.mergedBy ? ` by ${show(reported.mergedBy)}` : ''}
                              {typeof reported.mergedAt === 'string' && (
                                <>, {when(reported.mergedAt)}</>
                              )}{' '}
                              at <Mono>{show(reported.headSha).slice(0, 12)}</Mono> into{' '}
                              <code>{show(reported.baseBranch)}</code>
                              {typeof reported.mergeCommitSha === 'string' && (
                                <>
                                  {' '}
                                  (merge commit <Mono>{reported.mergeCommitSha.slice(0, 12)}</Mono>)
                                </>
                              )}
                              . Observed {when(show(reported.observedAt))}.
                            </dd>
                            <dt>Checks when observed</dt>
                            <dd>
                              {{
                                met: 'The approved runs were still the newest passing runs.',
                                unmet: 'Not every named check had passed.',
                                stale: 'A newer run of a named check existed.',
                                not_read: 'Not read.',
                                not_required: 'None required.',
                              }[show(result.requiredChecksAtObservation)] ?? '—'}
                              {typeof result.requiredChecksDetail === 'string' && (
                                <span className="block text-muted-foreground">
                                  {result.requiredChecksDetail}
                                </span>
                              )}
                            </dd>
                            <dt>Provider CI enforcement</dt>
                            <dd>Unknown</dd>
                          </dl>
                        ) : promote && typeof result.deploymentId === 'string' ? (
                          <>
                            <Link href={`/t/${tenantId}/d/${result.deploymentId}`}>Deployment</Link>{' '}
                            {show(result.status)} in {show(result.environment)}
                          </>
                        ) : (
                          <Facts value={result} />
                        )}
                        {result && <Technical value={result} />}
                      </dd>
                    </>
                  )}
                </dl>
              ) : r.canExecute ? (
                <div className="px-4 py-3">
                  <ActionForm
                    id="execute"
                    confirm={
                      external
                        ? {
                            title: 'Record the merge from GitHub?',
                            description:
                              'GitHub is read; nothing is merged by the platform. The merge is recorded only if GitHub reports it merged at the approved head into the approved branch. If it is still open, the request stays approved.',
                            action: 'Record merge',
                          }
                        : {
                            title: 'Execute this approved action now?',
                            description:
                              'The target is checked again and the action runs once. It cannot be undone from here.',
                            action: 'Execute now',
                          }
                    }
                    action={executeApprovalAction.bind(
                      null,
                      tenantId,
                      r.companyId,
                      r.id,
                      r.version,
                    )}
                    submit={external ? 'Record GitHub merge' : 'Execute now'}
                    pending={external ? 'Reading GitHub…' : 'Re-checking the target and executing…'}
                    fields={[]}
                  />
                </div>
              ) : (
                <p className="m-0 px-4 py-5 text-muted-foreground">
                  {r.status === 'approved'
                    ? 'Approved; a person with the approver role, or the person who asked, executes it.'
                    : 'Not executed.'}
                </p>
              )}
            </Section>
          </div>
        </div>
      </div>
    </>
  );
}
