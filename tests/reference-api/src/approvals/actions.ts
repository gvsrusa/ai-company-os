import type { Transaction } from 'kysely';
import type { z } from 'zod';
import {
  DeploymentPromoteRequest,
  DeploymentPromoteTarget,
  PullRequestMergeRequest,
  PullRequestMergeTarget,
} from '@aicos/contracts';
import {
  ProviderConflict,
  ProviderError,
  redact,
  type ChecksSummary,
  type PullRequestInfo,
} from '@aicos/integrations';
import {
  DEFAULT_APPROVAL_POLICY,
  DomainError,
  type ApprovalActionName,
  type ApprovalPolicyRule,
  type ErrorCode,
} from '@aicos/domain';
import {
  buildMergeTarget,
  lockMergeMode,
  storedCheckRead,
  verifyMergeMode,
  verifyRequiredChecks,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { parseTarget } from './targets.js';
import { architectureReuse, contractRetireException } from '../reuse/portfolio-actions.js';
import { dataExport, httpWrite, mcpCall } from '../integrations/actions.js';
import { github, type GitHubClientFactory } from '../engineering/engineering.service.js';
import type { SecretStore } from '../secrets/secret-store.js';
import { changeImplement } from '../incidents/change-actions.js';
import {
  gatedEnvironments,
  lockDeployment,
  promoteDeployment,
  replacedRelease,
  replacedReleaseStale,
} from '../releases/promotion.js';
import { verifyMergeEvidence } from '../engineering/contract-evidence.js';
import {
  lockPullRequestState,
  recordPullRequestState,
} from '../engineering/pull-request-states.js';
import { stagingBinding, stagingEvidenceProblem } from '../releases/staging-evidence.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

export interface ActionCtx {
  scope: TenantScope;
  correlationId: string;
}

/** What one execution attempt produced. A transient provider problem is thrown instead (503). */
export type ExecutionOutcome =
  | {
      kind: 'executed';
      result: Record<string, unknown>;
      evidence: { origin: string; artifactUri: string | null; summary: Record<string, unknown> };
    }
  | {
      kind: 'failed';
      error: string;
      /** The problem code of the refusal (default `conflict`). */
      code?: ErrorCode;
    };

export interface ExecutionDeps {
  trx: Trx;
  ctx: ActionCtx;
  companyId: string;
  /** The approval request being executed (locked by the caller). */
  requestId: string;
  /** Who approved it: distinct counting approvers under the request's policy version. */
  approvers: string[];
  github: GitHubClientFactory;
  /** Resolves env:/vault: credentials in the executing transaction (ADR-0047). */
  secrets: SecretStore;
  /** ALLOW_LOOPBACK_INTEGRATION_TARGETS (ADR-0036). */
  loopbackIntegrations: boolean;
}

/**
 * One gated action: how a request names its target, the exact stored target, the conservative
 * default policy, and the executor. Registering a new action is one entry here plus its executor.
 */
export interface ApprovalActionDef {
  defaultPolicy: Readonly<ApprovalPolicyRule>;
  /** Resolves a requester's target to the exact, canonical target (in the tenant transaction). */
  resolve(trx: Trx, ctx: ActionCtx, companyId: string, raw: unknown): Promise<object>;
  /** Short human title for the approval center. */
  title(target: unknown): string;
  /**
   * Performs the effect once, immediately after the caller re-checked status, expiry, policy
   * version and digest. It must re-read the live target and refuse if it changed.
   */
  execute(deps: ExecutionDeps, target: unknown): Promise<ExecutionOutcome>;
  /** Optional re-check of the stored target before an approving decision is recorded. */
  beforeApprove?(trx: Trx, target: unknown): Promise<void>;
}

// ------------------------------------------------------------------ pull_request.merge
type MergeTarget = In<typeof PullRequestMergeTarget>;

const pullRequestMerge: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,

  async resolve(trx, _ctx, companyId, raw) {
    const input = parseTarget(PullRequestMergeRequest, raw);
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
      .where('p.id', '=', input.pullRequestId)
      .where('p.company_id', '=', companyId)
      .executeTakeFirst();
    if (!pr) throw notFound();
    if (pr.state === 'open' && input.headSha && input.headSha !== pr.head_sha)
      throw new DomainError(
        'conflict',
        `Pull request #${pr.number} was last read at ${pr.head_sha.slice(0, 12)}, not ${input.headSha.slice(0, 12)}. Refresh it and review the new head.`,
      );
    // ADR-0075: the same builder as an agent's run-bound request (ADR-0063 evidence binding).
    const built = await buildMergeTarget(trx, pr);
    if (!built.ok) throw new DomainError(built.code, built.detail);
    const target: MergeTarget = PullRequestMergeTarget.parse(built.target);
    return target;
  },

  async beforeApprove(trx, raw) {
    const t = PullRequestMergeTarget.parse(raw);
    const v = await verifyMergeEvidence(trx, t);
    if (!v.ok) throw new DomainError(v.code, v.error);
    // ADR-0079: the bound policy and runs, against the pull request's last stored read.
    const c = await verifyRequiredChecks(trx, t, await storedCheckRead(trx, t.pullRequestId));
    if (!c.ok) throw new DomainError(c.code, c.error);
    // ADR-0082: who completes the merge is approved too; a changed mode cannot be approved.
    const m = await verifyMergeMode(trx, t);
    if (!m.ok) throw new DomainError(m.code, m.error);
  },

  title(raw) {
    const t = raw as MergeTarget;
    return `Merge ${t.owner}/${t.repo}#${t.number} at ${t.headSha.slice(0, 12)} into ${t.baseBranch}`;
  },

  async execute({ trx, ctx, companyId, approvers, github: client, secrets }, raw) {
    const t = PullRequestMergeTarget.parse(raw);
    const row = await trx
      .selectFrom('pull_requests as p')
      .innerJoin('repositories as r', 'r.id', 'p.repository_id')
      .leftJoin('connections as c', 'c.id', 'r.connection_id')
      .select([
        'p.id',
        'p.url',
        'p.repository_id',
        'p.number',
        'r.owner_name',
        'r.repo_name',
        'c.credential_ref',
        'c.status as connection_status',
      ])
      .where('p.id', '=', t.pullRequestId)
      .where('p.company_id', '=', companyId)
      .executeTakeFirst();
    if (
      !row ||
      row.repository_id !== t.repositoryId ||
      row.number !== t.number ||
      row.owner_name.toLowerCase() !== t.owner.toLowerCase() ||
      row.repo_name.toLowerCase() !== t.repo.toLowerCase()
    )
      return {
        kind: 'failed',
        error: 'The approved target no longer matches the tracked pull request.',
      };
    // ADR-0082: the mode the request was approved under must still be the repository's. The
    // shared lock holds a concurrent mode change until this execution ends; a changed mode
    // fails the request before anything reaches GitHub.
    await lockMergeMode(trx, t.repositoryId, false);
    const mode = await verifyMergeMode(trx, t);
    if (!mode.ok) return { kind: 'failed', error: mode.error, code: mode.code };
    // ADR-0063: stale or unbound evidence closes the request; a missing exception leaves it
    // approved (record the exception, then execute again).
    const evidence = await verifyMergeEvidence(trx, t);
    if (!evidence.ok) {
      if (evidence.final) return { kind: 'failed', error: evidence.error, code: evidence.code };
      throw new DomainError(evidence.code, evidence.error);
    }
    // ADR-0079: an edited policy, or a request raised without checks the repository now
    // requires, closes the request before anything reaches GitHub. `needsRead`: the bound runs
    // are re-judged on a fresh read of the approved head below, before the merge call.
    const policyVerdict = await verifyRequiredChecks(trx, t, null);
    if (!policyVerdict.ok && policyVerdict.final)
      return { kind: 'failed', error: policyVerdict.error, code: policyVerdict.code };
    const needsRead = !policyVerdict.ok;
    // Configuration problems leave the request approved: fix the connection and execute again.
    if (!row.credential_ref || row.connection_status !== 'active')
      throw new DomainError('conflict', 'The repository has no active GitHub connection.');
    const { gh, token } = await github(
      secrets,
      row.credential_ref,
      { tenantId: ctx.scope.tenantId, companyId, at: trx },
      client,
    );
    const permanent = (e: unknown): ExecutionOutcome => {
      if (e instanceof ProviderError && e.transient)
        throw new DomainError('not_ready', 'GitHub is unavailable right now. Try again shortly.');
      if (e instanceof ProviderError)
        return {
          kind: 'failed',
          error: redact(`GitHub refused the merge: ${e.message}`, [token]).slice(0, 2000),
        };
      throw e;
    };
    let live;
    try {
      live = await gh.getPullRequest(t.owner, t.repo, t.number);
    } catch (e) {
      return permanent(e);
    }
    if (mode.mode === 'external')
      return observeExternalMerge(trx, ctx, row, t, live, approvers, async () =>
        gh.getChecks(t.owner, t.repo, t.headSha),
      );
    if (live.headSha !== t.headSha)
      return {
        kind: 'failed',
        error: `The pull request head changed from ${t.headSha.slice(0, 12)} to ${live.headSha.slice(0, 12)} after approval. Request a new approval for the new head.`,
      };
    const observed = new Date();
    // ADR-0075: the approval names a destination too. A retarget keeps the head, and GitHub's
    // merge precondition covers only the head, so compare the branch GitHub reports now (also
    // for an already-merged pull request) and record it on the tracked pull request. A retarget
    // between this read and the merge call remains possible (documented race).
    if (live.baseBranch !== t.baseBranch) {
      await trx
        .updateTable('pull_requests')
        .set({ base_branch: live.baseBranch, observed_at: observed, needs_refresh: true })
        .where('id', '=', row.id)
        .execute();
      return {
        kind: 'failed',
        error:
          live.state === 'merged'
            ? `Pull request #${t.number} was merged into ${live.baseBranch}, not the approved ${t.baseBranch}.`
            : `The pull request now targets ${live.baseBranch}, not the approved ${t.baseBranch}. Request a new approval for the new destination.`,
      };
    }
    let merged: { mergeCommitSha: string | null; alreadyMerged: boolean };
    if (live.state === 'merged') {
      // Merged on GitHub at exactly the approved head (e.g. an earlier attempt whose response
      // was lost): record what GitHub reports, do not merge again.
      merged = { mergeCommitSha: null, alreadyMerged: true };
    } else if (live.state !== 'open') {
      return { kind: 'failed', error: `Pull request #${t.number} is ${live.state} on GitHub.` };
    } else {
      if (needsRead) {
        let fresh;
        try {
          fresh = await gh.getChecks(t.owner, t.repo, t.headSha);
        } catch (e) {
          return permanent(e);
        }
        const c = await verifyRequiredChecks(trx, t, fresh);
        if (!c.ok) {
          // A partial read leaves the request approved (read again and execute again); a newer
          // run, a missing or failed check, or another head closes it. No merge call either way.
          if (!c.final) throw new DomainError(c.code, c.error);
          return { kind: 'failed', error: c.error, code: c.code };
        }
      }
      try {
        const r = await gh.mergePullRequest(
          t.owner,
          t.repo,
          t.number,
          t.headSha,
          `Merge #${t.number} (approved in AI Company OS)`,
        );
        merged = { mergeCommitSha: r.mergeCommitSha, alreadyMerged: false };
      } catch (e) {
        if (e instanceof ProviderConflict)
          return {
            kind: 'failed',
            error: redact(`GitHub refused the merge: ${e.message}`, [token]).slice(0, 2000),
          };
        return permanent(e);
      }
    }
    // ADR-0116: GitHub reported the pull request merged; record the change from the stored state.
    const previous = await lockPullRequestState(trx, row.id);
    if (previous)
      await recordPullRequestState(
        trx,
        ctx,
        previous,
        live.state === 'merged'
          ? live
          : {
              state: 'merged',
              headSha: t.headSha,
              mergeCommitSha: merged.mergeCommitSha,
              mergedAt: null,
            },
        observed,
        'approved_merge',
      );
    // The next refresh records the merge time and stales outdated knowledge (KNW-010).
    await trx
      .updateTable('pull_requests')
      .set({
        state: 'merged',
        observed_at: observed,
        needs_refresh: true,
        ...(merged.mergeCommitSha ? { merge_commit_sha: merged.mergeCommitSha } : {}),
      })
      .where('id', '=', row.id)
      .execute();
    const result = {
      merged: true,
      alreadyMerged: merged.alreadyMerged,
      mergeCommitSha: merged.mergeCommitSha,
      pullRequestNumber: t.number,
      headSha: t.headSha,
    };
    return {
      kind: 'executed',
      result,
      evidence: { origin: 'github:pulls/merge', artifactUri: row.url, summary: result },
    };
  },
};

/**
 * ADR-0082: completion of an approved merge that a person performs on GitHub. The platform
 * makes no merge call; it records the merge only once GitHub reports it merged at exactly the
 * approved head into exactly the approved destination. An open pull request at the approved
 * head and destination leaves the request approved (complete it on GitHub, then record it
 * again); a closed, unmerged one, or one merged at another head or into another branch, fails
 * the request. What GitHub reported is recorded separately from who approved.
 */
async function observeExternalMerge(
  trx: Trx,
  ctx: ActionCtx,
  row: { id: string; url: string },
  t: MergeTarget,
  live: PullRequestInfo,
  approvers: string[],
  readChecks: () => Promise<ChecksSummary>,
): Promise<ExecutionOutcome> {
  const observed = new Date();
  const short = (s: string) => s.slice(0, 12);
  const stale = (set: { base_branch?: string } = {}) =>
    trx
      .updateTable('pull_requests')
      .set({ ...set, observed_at: observed, needs_refresh: true })
      .where('id', '=', row.id)
      .execute();
  if (live.state === 'closed') {
    await stale();
    return {
      kind: 'failed',
      code: 'pull_request_closed_unmerged',
      error: `Pull request #${t.number} was closed on GitHub without being merged. Nothing is recorded as merged; raise a new request if it is reopened.`,
    };
  }
  if (live.headSha !== t.headSha) {
    await stale();
    return {
      kind: 'failed',
      error:
        live.state === 'merged'
          ? `Pull request #${t.number} was merged on GitHub at ${short(live.headSha)}, not the approved head ${short(t.headSha)}. The approval is not completed.`
          : `The pull request head changed from ${short(t.headSha)} to ${short(live.headSha)} after approval. Request a new approval for the new head.`,
    };
  }
  if (live.baseBranch !== t.baseBranch) {
    await stale({ base_branch: live.baseBranch });
    return {
      kind: 'failed',
      error:
        live.state === 'merged'
          ? `Pull request #${t.number} was merged on GitHub into ${live.baseBranch}, not the approved ${t.baseBranch}. The approval is not completed.`
          : `The pull request now targets ${live.baseBranch}, not the approved ${t.baseBranch}. Request a new approval for the new destination.`,
    };
  }
  if (live.state !== 'merged')
    throw new DomainError(
      'external_merge_pending',
      `Pull request #${t.number} is still open on GitHub. Merge it there at ${short(t.headSha)} into ${t.baseBranch}, then record the merge here.`,
    );
  // The named checks at the time of observation, as a fact for the record: the merge already
  // happened on GitHub, so this does not decide the outcome. A failed read is recorded as such.
  let checksAtObservation: 'met' | 'unmet' | 'stale' | 'not_read' | 'not_required' = 'not_required';
  let checksDetail: string | null = null;
  if (t.requiredChecks) {
    try {
      const v = await verifyRequiredChecks(trx, t, await readChecks());
      checksAtObservation = v.ok ? 'met' : v.code === 'required_checks_stale' ? 'stale' : 'unmet';
      checksDetail = v.ok ? null : v.error.slice(0, 1000);
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      checksAtObservation = 'not_read';
      checksDetail = 'GitHub did not return the check runs of the approved head.';
    }
  }
  // ADR-0116: GitHub reported the pull request merged; record the change from the stored state.
  const previous = await lockPullRequestState(trx, row.id);
  if (previous) await recordPullRequestState(trx, ctx, previous, live, observed, 'approved_merge');
  await trx
    .updateTable('pull_requests')
    .set({
      state: 'merged',
      observed_at: observed,
      needs_refresh: true,
      ...(live.mergeCommitSha ? { merge_commit_sha: live.mergeCommitSha } : {}),
    })
    .where('id', '=', row.id)
    .execute();
  const result = {
    merged: true,
    completedOn: 'github',
    alreadyMerged: true,
    mergeCommitSha: live.mergeCommitSha,
    pullRequestNumber: t.number,
    headSha: t.headSha,
    baseBranch: t.baseBranch,
    // Who approved, in this platform; what GitHub reported, separately.
    approvedBy: approvers,
    github: {
      state: live.state,
      headSha: live.headSha,
      baseBranch: live.baseBranch,
      mergedAt: live.mergedAt,
      mergedBy: live.mergedBy ?? null,
      mergeCommitSha: live.mergeCommitSha,
      observedAt: observed.toISOString(),
    },
    requiredChecksAtObservation: checksAtObservation,
    ...(checksDetail ? { requiredChecksDetail: checksDetail } : {}),
    providerCiEnforcement: 'unknown',
  };
  return {
    kind: 'executed',
    result,
    evidence: { origin: 'github:pulls/observed-merge', artifactUri: row.url, summary: result },
  };
}

// ------------------------------------------------------------------ deployment.promote
type PromoteTarget = In<typeof DeploymentPromoteTarget>;

/**
 * Promotes a requested deployment (OPS-003, ADR-0038). The target binds the application,
 * environment, revision and artifact digest; any change to the deployment after approval makes
 * the execution fail, and a new approval is needed.
 */
const deploymentPromote: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,

  async resolve(trx, _ctx, companyId, raw) {
    const input = parseTarget(DeploymentPromoteRequest, raw);
    const d = await trx
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', input.deploymentId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!d) throw notFound();
    if (d.status !== 'requested')
      throw new DomainError(
        'conflict',
        `Only a requested deployment can be promoted (this one is ${d.status}).`,
      );
    // An approval nobody needs would only linger open: refuse it for ungated environments.
    if (!(await gatedEnvironments(trx, companyId)).includes(d.environment))
      throw new DomainError(
        'conflict',
        `Promotion to ${d.environment} needs no approval under this company's policy; promote it directly.`,
      );
    const replaced = await replacedRelease(trx, d.application_id, d.environment);
    // ADR-0087: the replaced release's artifact too, so two builds of one revision are told apart.
    const replacedRow = replaced
      ? await trx
          .selectFrom('deployments')
          .select(['artifact_digest', 'build_id'])
          .where('id', '=', replaced.deploymentId)
          .executeTakeFirst()
      : undefined;
    const target: PromoteTarget = {
      deploymentId: d.id,
      applicationId: d.application_id,
      environment: d.environment,
      revision: d.revision,
      artifactDigest: d.artifact_digest,
      // ADR-0087: the exact recorded artifact, not any build of that revision and digest.
      artifactId: d.artifact_id,
      buildId: d.build_id,
      repositoryId: d.repository_id,
      // ADR-0084: the release this promotion replaces (null: a first launch).
      replaces:
        replaced && replacedRow
          ? {
              ...replaced,
              artifactDigest: replacedRow.artifact_digest,
              buildId: replacedRow.build_id,
            }
          : replaced,
      // ADR-0085: the verified staging deployment and deciding check it promotes, if any.
      ...stagingBinding(d),
    };
    const staging = await stagingEvidenceProblem(trx, d);
    if (staging) throw new DomainError(staging.code, staging.detail);
    return target;
  },

  title(raw) {
    const t = raw as PromoteTarget;
    const from =
      t.replaces === undefined
        ? ''
        : t.replaces
          ? `, replacing ${t.replaces.revision.slice(0, 12)}${
              t.replaces.revision === t.revision && t.replaces.artifactDigest
                ? ` (${t.replaces.artifactDigest.slice(7, 19)})`
                : ''
            }`
          : ', first launch';
    return `Promote ${t.revision.slice(0, 12)} (${t.artifactDigest.slice(7, 19)}) to ${t.environment}${from}`;
  },

  // ADR-0084: an approval is decided against the release live now; another one means a new review.
  async beforeApprove(trx, raw) {
    const t = DeploymentPromoteTarget.parse(raw);
    const stale = await replacedReleaseStale(trx, t);
    if (stale) throw new DomainError('release_predecessor_stale', stale);
    // ADR-0085: decided against the staging evidence as it stands now.
    const d = await trx
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', t.deploymentId)
      .executeTakeFirst();
    const staging = d ? await stagingEvidenceProblem(trx, d, t.stagingEvidence ?? null) : null;
    if (staging) throw new DomainError(staging.code, staging.detail);
  },

  async execute({ trx, ctx, companyId, requestId, github: client, secrets }, raw) {
    const t = DeploymentPromoteTarget.parse(raw);
    const d = await lockDeployment(trx, t.deploymentId);
    if (
      !d ||
      d.company_id !== companyId ||
      d.application_id !== t.applicationId ||
      d.environment !== t.environment
    )
      return { kind: 'failed', error: 'The approved deployment no longer exists as approved.' };
    if (
      d.revision !== t.revision ||
      d.artifact_digest !== t.artifactDigest ||
      (t.artifactId !== undefined && d.artifact_id !== t.artifactId) ||
      (t.buildId !== undefined && d.build_id !== t.buildId) ||
      (t.repositoryId !== undefined && d.repository_id !== t.repositoryId)
    )
      return {
        kind: 'failed',
        error: `The deployment changed after approval (now ${d.revision.slice(0, 12)} / ${d.artifact_digest.slice(0, 19)}, build ${d.build_id.slice(0, 8)}). Request a new approval for the new artifact.`,
      };
    if (d.status !== 'requested')
      return {
        kind: 'failed',
        error: `The deployment is ${d.status}; only a requested deployment can be promoted.`,
      };
    // ADR-0085: re-evaluated under the staging deployment's verification lock; a refusal sends
    // nothing to a provider.
    const staging = await stagingEvidenceProblem(trx, d, t.stagingEvidence ?? null);
    if (staging) return { kind: 'failed', error: staging.detail, code: staging.code };
    const out = await promoteDeployment(trx, ctx, client, secrets, d, requestId, {
      replaces: t.replaces,
    });
    if (out.kind === 'failed')
      return { kind: 'failed', error: out.error, ...(out.code ? { code: out.code } : {}) };
    const r = out.deployment;
    const result = {
      deploymentId: r.id,
      status: r.status,
      provider: r.provider,
      externalId: r.external_id,
      revision: r.revision,
      artifactDigest: r.artifact_digest,
      environment: r.environment,
    };
    return {
      kind: 'executed',
      result,
      evidence: {
        origin: r.provider === 'github' ? 'github:deployments' : 'platform:deployment-record',
        artifactUri: r.external_url,
        summary: result,
      },
    };
  },
};

/** The registry of gated actions the platform can execute (ADR-0033). */
export const APPROVAL_REGISTRY: Readonly<Record<ApprovalActionName, ApprovalActionDef>> = {
  'pull_request.merge': pullRequestMerge,
  'http.write': httpWrite,
  'mcp.call': mcpCall,
  'data.export': dataExport,
  'deployment.promote': deploymentPromote,
  'architecture.reuse': architectureReuse,
  'contract.retire_exception': contractRetireException,
  'change.implement': changeImplement,
};

export function actionDef(action: string): ApprovalActionDef | undefined {
  return Object.hasOwn(APPROVAL_REGISTRY, action)
    ? APPROVAL_REGISTRY[action as ApprovalActionName]
    : undefined;
}

/** What each action does, for a stored target its own title cannot render (ADR-0095). */
const FALLBACK_TITLE: Readonly<Record<ApprovalActionName, string>> = {
  'pull_request.merge': 'Merge a pull request',
  'http.write': 'Write to an HTTP integration',
  'mcp.call': 'Call an MCP tool',
  'data.export': 'Export data',
  'deployment.promote': 'Promote a deployment',
  'architecture.reuse': 'Reuse an architecture decision',
  'contract.retire_exception': 'Retire a contract version by exception',
  'change.implement': 'Implement a change',
};

/**
 * The one title of an approval request, in the approval center and in search (ADR-0095). A target
 * recorded before its action's current shape (a legacy target missing fields the title reads)
 * gets the action's plain description with "(earlier request format)", never an error; an
 * unknown action shows its name.
 */
export function approvalTitle(action: string, target: unknown): string {
  const def = actionDef(action);
  if (!def) return action;
  try {
    const title = def.title(target);
    if (typeof title === 'string' && title.length > 0 && !title.includes('undefined')) return title;
  } catch {
    // Fall through: the stored target predates the fields this title reads.
  }
  return `${FALLBACK_TITLE[action as ApprovalActionName]} (earlier request format)`;
}
