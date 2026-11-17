import type { Transaction } from 'kysely';
import type { z } from 'zod';
import { PullRequestMergeRequest, PullRequestMergeTarget } from '@aicos/contracts';
import { ProviderConflict, ProviderError, redact } from '@aicos/integrations';
import {
  DEFAULT_APPROVAL_POLICY,
  DomainError,
  type ApprovalActionName,
  type ApprovalPolicyRule,
} from '@aicos/domain';
import type { DB as Schema, TenantScope } from '@aicos/database';
import { parse } from '../common/validation.js';
import { dataExport, httpWrite, mcpCall } from '../integrations/actions.js';
import { github, type GitHubClientFactory } from '../engineering/engineering.service.js';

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
  | { kind: 'failed'; error: string };

export interface ExecutionDeps {
  trx: Trx;
  ctx: ActionCtx;
  companyId: string;
  github: GitHubClientFactory;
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
}

/** Validates an action's target, reporting errors under `target.`. */
function parseTarget<T extends z.ZodType>(schema: T, raw: unknown): z.infer<T> {
  try {
    return parse(schema, raw);
  } catch (e) {
    if (e instanceof DomainError && Array.isArray(e.extra.errors))
      throw new DomainError('validation_failed', e.detail, {
        errors: (e.extra.errors as { path: string; message: string }[]).map((x) => ({
          path: x.path === '(body)' ? 'target' : `target.${x.path}`,
          message: x.message,
        })),
      });
    throw e;
  }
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
    if (pr.state !== 'open')
      throw new DomainError(
        'conflict',
        `Only an open pull request can be merged (#${pr.number} is ${pr.state}).`,
      );
    if (input.headSha && input.headSha !== pr.head_sha)
      throw new DomainError(
        'conflict',
        `Pull request #${pr.number} was last read at ${pr.head_sha.slice(0, 12)}, not ${input.headSha.slice(0, 12)}. Refresh it and review the new head.`,
      );
    const target: MergeTarget = {
      pullRequestId: pr.id,
      repositoryId: pr.repository_id,
      owner: pr.owner_name,
      repo: pr.repo_name,
      number: pr.number,
      headSha: pr.head_sha,
      baseBranch: pr.base_branch,
    };
    return target;
  },

  title(raw) {
    const t = raw as MergeTarget;
    return `Merge ${t.owner}/${t.repo}#${t.number} at ${t.headSha.slice(0, 12)} into ${t.baseBranch}`;
  },

  async execute({ trx, ctx, companyId, github: client }, raw) {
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
    // Configuration problems leave the request approved: fix the connection and execute again.
    if (!row.credential_ref || row.connection_status !== 'active')
      throw new DomainError('conflict', 'The repository has no active GitHub connection.');
    const { gh, token } = github(row.credential_ref, ctx.scope.tenantId, client);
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
    if (live.headSha !== t.headSha)
      return {
        kind: 'failed',
        error: `The pull request head changed from ${t.headSha.slice(0, 12)} to ${live.headSha.slice(0, 12)} after approval. Request a new approval for the new head.`,
      };
    const observed = new Date();
    let merged: { mergeCommitSha: string | null; alreadyMerged: boolean };
    if (live.state === 'merged') {
      // Merged on GitHub at exactly the approved head (e.g. an earlier attempt whose response
      // was lost): record what GitHub reports, do not merge again.
      merged = { mergeCommitSha: null, alreadyMerged: true };
    } else if (live.state !== 'open') {
      return { kind: 'failed', error: `Pull request #${t.number} is ${live.state} on GitHub.` };
    } else {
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
    // The next refresh records the merge time and stales outdated knowledge (KNW-010).
    await trx
      .updateTable('pull_requests')
      .set({ state: 'merged', observed_at: observed, needs_refresh: true })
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

/** The registry of gated actions the platform can execute (ADR-0033). */
export const APPROVAL_REGISTRY: Readonly<Record<ApprovalActionName, ApprovalActionDef>> = {
  'pull_request.merge': pullRequestMerge,
  'http.write': httpWrite,
  'mcp.call': mcpCall,
  'data.export': dataExport,
};

export function actionDef(action: string): ApprovalActionDef | undefined {
  return Object.hasOwn(APPROVAL_REGISTRY, action)
    ? APPROVAL_REGISTRY[action as ApprovalActionName]
    : undefined;
}
