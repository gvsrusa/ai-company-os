import Link from 'next/link';
import { ApprovalRequest } from '@aicos/contracts';
import { when } from '@/components/chrome';
import { Mono, PageHead, Section, StatusBadge } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { personLabel } from '@/components/person';
import { decideApprovalAction, executeApprovalAction } from '@/app/approval-actions';
import { api } from '@/server/api';
import { loadPeople, loadTenant, must } from '@/server/data';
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
            <span>
              Expires <Mono>{when(r.expiresAt)}</Mono>
            </span>
            <span title="Record version. Decisions must start from the latest version.">
              <Mono>v{r.version}</Mono>
            </span>
          </>
        }
      />

      {r.canDecide && (
        <section
          aria-labelledby="decide-h"
          className="mb-5 grid gap-3 rounded-xl border border-l-[3px] border-l-warning p-4"
        >
          <div>
            <h2 id="decide-h" className="m-0 text-sm font-semibold">
              This request is waiting for your decision
            </h2>
            <p className="m-0 max-w-[68ch] text-muted-foreground">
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
              {requester}, <Mono>{when(r.createdAt)}</Mono>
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
            <dd>
              <Mono>{when(r.expiresAt)}</Mono>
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
              ) : (
                <code className="break-all">{JSON.stringify(t)}</code>
              )}
            </dd>
            <dt>Target digest</dt>
            <dd className="break-all">
              <Mono>{r.targetDigest}</Mono>
            </dd>
          </dl>
          <p className="m-0 max-w-[68ch] px-4 py-3 text-muted-foreground">
            The approval binds this exact target. If it changes before execution (for example a new
            commit on the pull request), execution is refused and a new request is needed. You never
            decide a request you raised, or one raised by an agent run you started.
          </p>
        </Section>

        <Section id="decisions-h" title="Decisions" count={r.decisions.length}>
          {r.decisions.length === 0 ? (
            <p className="m-0 px-4 py-5 text-muted-foreground">No decisions yet.</p>
          ) : (
            <ul className="m-0 list-none divide-y p-0">
              {r.decisions.map((d) => (
                <li key={d.id} className="px-4 py-2">
                  <span className="font-semibold">{personLabel(d.actorId, people)}</span>{' '}
                  {d.decision} <Mono>{when(d.createdAt)}</Mono>: {d.reason}
                  {d.policyVersion !== r.policy.version &&
                    ' (under an earlier policy; not counted)'}
                </li>
              ))}
            </ul>
          )}
        </Section>

        <Section id="exec-h" title="Execution">
          {r.execution ? (
            <dl className="kv px-4 py-3">
              <dt>Attempted by</dt>
              <dd>
                {personLabel(r.execution.by, people)}, <Mono>{when(r.execution.at)}</Mono>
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
                    <code className="break-all">{JSON.stringify(r.execution.result)}</code>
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
                action={executeApprovalAction.bind(null, tenantId, r.id, r.version)}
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
