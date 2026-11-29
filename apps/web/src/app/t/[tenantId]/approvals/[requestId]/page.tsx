import Link from 'next/link';
import { TriangleAlert } from 'lucide-react';
import { ApprovalRequest, PullRequest } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { personLabel } from '@/components/person';
import {
  decideApprovalAction,
  executeApprovalAction,
  revokeApprovalAction,
} from '@/app/approval-actions';
import { FormOverlay } from '@/components/overlay';
import { MergeEvidence } from '@/components/contract-evidence';
import { MergeRequiredChecks } from '@/components/required-checks';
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

/** One gated high-risk action (ADR-0033): its exact target, the decisions, and execution. */
export default async function ApprovalRequestPage({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}) {
  const { tenantId, requestId } = await params;
  const [tenant, r, people] = await Promise.all([
    loadTenant(tenantId),
    api(ApprovalRequest, `/v1/approval-requests/${encodeURIComponent(requestId)}`, {
      tenantId,
    }).then(must),
    loadPeople(tenantId),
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
  const result = r.execution?.result ?? null;
  return (
    <>
      <nav aria-label="Breadcrumb" className="crumbs">
        <Link href={`/t/${tenantId}`}>{tenant.name}</Link> ›{' '}
        <Link href={`/t/${tenantId}/approvals`}>Approvals</Link> › <span>{r.title}</span>
      </nav>
      <PageHead
        title={r.title}
        meta={
          <>
            <StatusBadge status={r.status} />
            <span>Expires {when(r.expiresAt)}</span>
            <span title="Record version. Decisions must start from the latest version.">
              <Mono>v{r.version}</Mono>
            </span>
          </>
        }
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

      {stuck && (
        <section
          aria-labelledby="stuck-h"
          className="mb-5 grid gap-1 rounded-lg border bg-warning/5 p-4"
        >
          <h2 id="stuck-h" className="m-0 flex items-start gap-1.5 text-sm font-semibold">
            <TriangleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
            {approvers === 0
              ? 'No one else in this organization can approve this yet'
              : `Needs ${needed} approval${needed > 1 ? 's' : ''} from people other than you; only ${approvers} can give one`}
          </h2>
          <p className="m-0 max-w-[68ch] text-muted-foreground">
            You can’t approve a request you raised. It needs an {r.policy.approverRole} or higher
            other than you.{' '}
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

      {r.canDecide && (
        <section aria-labelledby="decide-h" className="mb-5 grid gap-3 rounded-lg border p-4">
          <div>
            <h2 id="decide-h" className="m-0 text-sm font-semibold">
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
            <dt>Requested by</dt>
            <dd>
              {requester}, {when(r.createdAt)}
              {r.runId && (
                <>
                  {' '}
                  (<Link href={`/t/${tenantId}/run/${r.runId}`}>run</Link>)
                </>
              )}
            </dd>
            <dt>Reason</dt>
            <dd>{r.reason}</dd>
            <dt>Policy</dt>
            <dd>
              {r.policy.requiredApprovals} distinct approval
              {r.policy.requiredApprovals > 1 ? 's' : ''} by an {r.policy.approverRole} or higher
              (policy version {r.policy.version}). Approved so far: {r.approvals}.
            </dd>
            <dt>Expires</dt>
            <dd>{when(r.expiresAt)}</dd>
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
                  Revision <Mono>{show(t.revision).slice(0, 12)}</Mono> → {show(t.environment)} (
                  <Link href={`/t/${tenantId}/d/${show(t.deploymentId)}`}>deployment</Link>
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
            The approval binds this exact target. If it changes before execution (for example a new
            commit on the pull request), execution is refused and a new request is needed. You don’t
            decide a request you raised, or one raised by an agent run you started, unless the
            company allows a sole approver and nobody else holds the approver role.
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
        </Section>

        <Section id="decisions-h" title="Decisions" count={r.decisions.length}>
          {r.decisions.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No decisions yet.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {r.decisions.map((d) => (
                <li key={d.id} className="px-4 py-2">
                  <span className="font-semibold">{personLabel(d.actorId, people)}</span>{' '}
                  {d.decision}
                  {d.soleApprover && ' as the sole approver'} {when(d.createdAt)}: {d.reason}
                  {d.policyVersion !== r.policy.version &&
                    ' (under an earlier policy; not counted)'}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section id="exec-h" title="Execution">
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
                confirm={{
                  title: 'Execute this approved action now?',
                  description:
                    'The target is checked again and the action runs once. It cannot be undone from here.',
                  action: 'Execute now',
                }}
                action={executeApprovalAction.bind(null, tenantId, r.companyId, r.id, r.version)}
                submit="Execute now"
                pending="Re-checking the target and executing…"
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
    </>
  );
}
