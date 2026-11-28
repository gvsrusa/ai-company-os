import { createHash } from 'node:crypto';
import type { Transaction } from 'kysely';
import type { WorkEnvelope } from '@aicos/agent-runtime';
import { buildMergeTarget, type DB } from '@aicos/database';
import { PullRequestMergeTarget } from '@aicos/contracts';
import { canonicalJson, DEFAULT_APPROVAL_POLICY, DEFAULT_POLICY_VERSION } from '@aicos/domain';
import { correlationOf, ToolInputError } from './coding.js';

type Trx = Transaction<DB>;

/**
 * `request_pull_request_merge` (high risk, NFR-002): records a pending approval request for the
 * exact head and destination of one open pull request of the run's task, built exactly as the
 * API builds a person's request (ADR-0075), contract evidence included. The worker never merges: a person
 * approves, and a person executes through the API, which re-checks everything first.
 * The insert is admitted by a run-bound row policy (this run, its agent, its company, pending).
 */
export async function requestPullRequestMerge(
  trx: Trx,
  env: WorkEnvelope,
  run: { company_id: string; task_id: string; agent_id: string; correlation_id: string | null },
  args: Record<string, unknown>,
): Promise<{ data: unknown; event: Record<string, unknown> }> {
  const number = args.pullRequestNumber;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0)
    throw new ToolInputError('pullRequestNumber must be a positive integer');
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (reason.length < 1 || reason.length > 2000)
    throw new ToolInputError('reason must be 1-2000 characters');

  const pr = await trx
    .selectFrom('pull_requests as p')
    .innerJoin('repositories as r', 'r.id', 'p.repository_id')
    .select([
      'p.id',
      'p.repository_id',
      'p.number',
      'p.head_sha',
      'p.base_branch',
      'p.state',
      'r.owner_name',
      'r.repo_name',
    ])
    .innerJoin('tasks as t', (j) =>
      j.onRef('t.id', '=', 'p.task_id').onRef('t.repository_id', '=', 'p.repository_id'),
    )
    .where('p.task_id', '=', run.task_id)
    .where('p.number', '=', number)
    .executeTakeFirst();
  if (!pr) throw new ToolInputError(`this task has no pull request #${number}`);
  if (pr.state !== 'open') throw new ToolInputError(`pull request #${number} is ${pr.state}`);
  // ADR-0075: the API's builder, read as this run. A request people could never approve (closed
  // pull request, missing or stale contract evidence) is refused here with the reason, before
  // anything is enqueued.
  const built = await buildMergeTarget(trx, pr);
  if (!built.ok) throw new ToolInputError(`${built.code}: ${built.detail}`);
  const target = PullRequestMergeTarget.parse(built.target);
  const row = await recordApprovalRequest(trx, env, run, {
    action: 'pull_request.merge',
    target,
    reason,
    extra: { pullRequestId: pr.id },
    duplicate: `an approval request to merge pull request #${number} at ${pr.head_sha.slice(0, 12)} is already open`,
  });
  return {
    data: {
      status: 'approval pending',
      approvalRequestId: row.id,
      pullRequest: { number: pr.number, headSha: pr.head_sha },
      requiredApprovals: row.required_approvals,
      expiresAt: row.expires_at.toISOString(),
      note: 'Nothing was merged. People decide and execute the merge; continue with your task.',
    },
    event: { approvalRequestId: row.id, targetDigest: row.digest },
  };
}

/**
 * Records a pending approval request for a gated action of this run (its agent, its company),
 * closing a lapsed open request for the same target first. Admitted by the run-bound row policy;
 * the database derives the policy snapshot and expiry (0014). Audited as the agent, with an
 * outbox event. Throws ToolInputError when a request for the exact target is already open.
 */
export async function recordApprovalRequest(
  trx: Trx,
  env: WorkEnvelope,
  run: { company_id: string; agent_id: string; correlation_id: string | null },
  req: {
    action: string;
    target: Record<string, unknown>;
    reason: string;
    extra?: Record<string, unknown>;
    duplicate: string;
  },
): Promise<{
  id: string;
  status: string;
  expires_at: Date;
  required_approvals: number;
  digest: string;
}> {
  const json = canonicalJson(req.target);
  if (Buffer.byteLength(json) > 4096)
    throw new ToolInputError('the request is too large to be approved (over 4096 bytes)');
  const digest = `sha256:${createHash('sha256').update(json).digest('hex')}`;
  const policy = await trx
    .selectFrom('approval_policies')
    .select(['version', 'required_approvals', 'approver_role', 'expires_after_hours'])
    .where('company_id', '=', run.company_id)
    .where('action', '=', req.action)
    .executeTakeFirst();
  // A lapsed open request for the same target blocks nothing: close it (narrow worker policy:
  // status → expired, only for open requests of this company past their expiry), audited.
  const lapsed = await trx
    .selectFrom('approval_requests')
    .select(['id', 'expires_at'])
    .where('action', '=', req.action)
    .where('target_digest', '=', digest)
    .where('status', 'in', ['pending', 'approved'])
    .where('expires_at', '<=', new Date())
    .execute();
  for (const l of lapsed) {
    await trx
      .updateTable('approval_requests')
      .set({ status: 'expired' })
      .where('id', '=', l.id)
      .execute();
    await trx
      .insertInto('audit_events')
      .values({
        tenant_id: env.tenantId,
        actor_type: 'agent',
        actor_id: run.agent_id,
        action: 'approval_request.expired',
        resource_type: 'approval_request',
        resource_id: l.id,
        correlation_id: correlationOf(run),
        event_metadata: JSON.stringify({
          expiresAt: l.expires_at.toISOString(),
          closedBy: 'new request for the same target',
          runId: env.runId,
        }),
      })
      .execute();
  }
  // The database derives the snapshot and expiry from the current policy (0014); these values
  // only describe it to the model.
  const hours = policy?.expires_after_hours ?? DEFAULT_APPROVAL_POLICY.expiresAfterHours;
  const row = await trx
    .insertInto('approval_requests')
    .values({
      tenant_id: env.tenantId,
      company_id: run.company_id,
      action: req.action,
      target: json,
      target_digest: digest,
      requested_by_type: 'agent',
      requested_by_id: run.agent_id,
      run_id: env.runId,
      reason: req.reason,
      policy_version: policy?.version ?? DEFAULT_POLICY_VERSION,
      required_approvals: policy?.required_approvals ?? DEFAULT_APPROVAL_POLICY.requiredApprovals,
      approver_role: policy?.approver_role ?? DEFAULT_APPROVAL_POLICY.approverRole,
      expires_at: new Date(Date.now() + hours * 3_600_000),
    })
    .onConflict((oc) =>
      oc
        .columns(['tenant_id', 'action', 'target_digest'])
        .where('status', 'in', ['pending', 'approved'])
        .doNothing(),
    )
    .returning(['id', 'status', 'expires_at', 'required_approvals'])
    .executeTakeFirst();
  if (!row) throw new ToolInputError(req.duplicate);
  const correlationId = correlationOf(run);
  await trx
    .insertInto('audit_events')
    .values({
      tenant_id: env.tenantId,
      actor_type: 'agent',
      actor_id: run.agent_id,
      action: 'approval_request.created',
      resource_type: 'approval_request',
      resource_id: row.id,
      correlation_id: correlationId,
      event_metadata: JSON.stringify({
        action: req.action,
        targetDigest: digest,
        runId: env.runId,
        ...req.extra,
      }),
    })
    .execute();
  await trx
    .insertInto('outbox_events')
    .values({
      tenant_id: env.tenantId,
      event_type: 'ApprovalRequested',
      aggregate_type: 'approval_request',
      aggregate_id: row.id,
      aggregate_version: 1,
      payload: JSON.stringify({
        id: row.id,
        action: req.action,
        targetDigest: digest,
        runId: env.runId,
        correlationId,
      }),
    })
    .execute();
  return { ...row, digest };
}
