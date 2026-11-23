import Link from 'next/link';
import { ApprovalRequest } from '@aicos/contracts';
import { label, when } from '@/components/chrome';
import { ActionForm } from '@/components/action-form';
import { personLabel } from '@/components/person';
import { decideApprovalAction, executeApprovalAction } from '@/app/approval-actions';
import { api } from '@/server/api';
import { loadPeople, must } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Approval request' };

export const dynamic = 'force-dynamic';

const TAG: Record<string, string> = {
  approved: 'tag-verified',
  executed: 'tag-verified',
  rejected: 'tag-stale',
  failed: 'tag-stale',
  expired: 'tag-stale',
};

/** One gated high-risk action (ADR-0033): its exact target, the decisions, and execution. */
export default async function ApprovalRequestPage({
  params,
}: {
  params: Promise<{ tenantId: string; requestId: string }>;
}) {
  const { tenantId, requestId } = await params;
  const [r, people] = await Promise.all([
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
      <p>
        <Link href={`/t/${tenantId}/approvals`}>Approvals</Link>
      </p>
      <h1>{r.title}</h1>
      <dl className="kv">
        <dt>Status</dt>
        <dd>
          <span className={`tag ${TAG[r.status] ?? ''}`}>{label(r.status)}</span>
        </dd>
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
          {r.policy.requiredApprovals} distinct approval{r.policy.requiredApprovals > 1 ? 's' : ''}{' '}
          by an {r.policy.approverRole} or higher (policy version {r.policy.version}). Approved so
          far: {r.approvals}.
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
              at <span className="digest">{String(t.headSha)}</span> into{' '}
              <code>{String(t.baseBranch)}</code>
            </>
          ) : (
            <code>{JSON.stringify(t)}</code>
          )}
        </dd>
        <dt>Target digest</dt>
        <dd>
          <span className="digest">{r.targetDigest}</span>
        </dd>
      </dl>
      <p className="hint">
        The approval binds this exact target. If it changes before execution (for example a new
        commit on the pull request), execution is refused and a new request is needed. You never
        decide a request you raised, or one raised by an agent run you started.
      </p>

      <section className="section" aria-labelledby="decisions-h">
        <h2 id="decisions-h">Decisions</h2>
        {r.decisions.length === 0 ? (
          <p className="empty">No decisions yet.</p>
        ) : (
          <ul>
            {r.decisions.map((d) => (
              <li key={d.id}>
                {personLabel(d.actorId, people)} {d.decision} {when(d.createdAt)}: {d.reason}
                {d.policyVersion !== r.policy.version && ' (under an earlier policy; not counted)'}
              </li>
            ))}
          </ul>
        )}
        {r.canDecide && (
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
        )}
      </section>

      <section className="section" aria-labelledby="exec-h">
        <h2 id="exec-h">Execution</h2>
        {r.execution ? (
          <dl className="kv">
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
                  <code>{JSON.stringify(r.execution.result)}</code>
                </dd>
              </>
            )}
          </dl>
        ) : r.canExecute ? (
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
        ) : (
          <p className="empty">
            {r.status === 'approved'
              ? 'Approved; a person with the approver role, or the person who asked, executes it.'
              : 'Not executed.'}
          </p>
        )}
      </section>
    </>
  );
}
