import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import {
  PullRequestMergeTarget,
  type MergeCompletion,
  type RepositoryMergeMode,
  type RepositoryMergeModeUpdate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import {
  boundMergeMode,
  lockMergeMode,
  mergeModeOf,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const stalePrecondition = () =>
  new DomainError('precondition_failed', 'If-Match does not match the current version.');

interface Ctx {
  scope: TenantScope;
  role: string;
  correlationId: string;
}
const manager = (role: string) => role === 'owner' || role === 'admin';
const said = (m: string) => (m === 'external' ? 'on GitHub' : 'through the platform');

/**
 * Destination-safe merge mode per repository (ADR-0082): who completes an approved merge, and
 * what an approval page shows for completing it. The connection cannot read GitHub's branch
 * rules, so provider-side CI enforcement is always reported as unknown.
 */
@Injectable()
export class MergeModeService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async repository(trx: Trx, repositoryId: string) {
    const repo = await trx
      .selectFrom('repositories')
      .select(['id', 'company_id'])
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo) throw notFound();
    return repo;
  }

  private async view(trx: Trx, repositoryId: string): Promise<In<typeof RepositoryMergeMode>> {
    const row = await trx
      .selectFrom('repository_merge_modes')
      .selectAll()
      .where('repository_id', '=', repositoryId)
      .executeTakeFirst();
    return {
      repositoryId,
      mode: row?.mode ?? 'direct',
      version: row?.version ?? 0,
      updatedBy: row?.updated_by ?? null,
      updatedAt: row ? row.updated_at.toISOString() : null,
      providerCiEnforcement: 'unknown',
    };
  }

  async get(scope: TenantScope, repositoryId: string) {
    return withTenantTx(this.db, scope, async (trx) =>
      this.view(trx, (await this.repository(trx, repositoryId)).id),
    );
  }

  /**
   * Replaces the merge mode (owners and admins; If-Match "0" while none is stored). Waits for
   * running merge executions of the repository (exclusive mode lock), then revokes, as the
   * caller, every open merge request of the repository bound to another mode or version: none
   * of them could complete any more. Setting the current mode again is a no-op.
   */
  async put(
    ctx: Ctx,
    repositoryId: string,
    expected: number,
    input: In<typeof RepositoryMergeModeUpdate>,
  ) {
    if (!manager(ctx.role))
      throw new DomainError('forbidden', 'Only an owner or admin can change the merge mode.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const repo = await this.repository(trx, repositoryId);
      // Lock order as in execution (request row, then mode lock), so the two never deadlock:
      // the open merge requests of this repository first, waiting for a running execution.
      const open = await trx
        .selectFrom('approval_requests')
        .select(['id', 'target', 'target_digest', 'status'])
        .where('action', '=', 'pull_request.merge')
        .where('status', 'in', ['pending', 'approved'])
        .where(sql<string>`target->>'repositoryId'`, '=', repo.id)
        .forUpdate()
        .execute();
      await lockMergeMode(trx, repo.id, true);
      const current = await this.view(trx, repo.id);
      if (current.version !== expected) throw stalePrecondition();
      if (current.mode === input.mode) return { ...current, invalidatedRequestIds: [] };
      if (current.version === 0)
        await trx
          .insertInto('repository_merge_modes')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: repo.company_id,
            repository_id: repo.id,
            mode: input.mode,
            updated_by: ctx.scope.userId,
          })
          .execute();
      else {
        const r = await trx
          .updateTable('repository_merge_modes')
          .set({ mode: input.mode, updated_by: ctx.scope.userId, updated_at: new Date() })
          .where('repository_id', '=', repo.id)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1) throw stalePrecondition();
      }
      const next = await this.view(trx, repo.id);
      const reason = `The repository's merge mode changed: merges are now completed ${said(next.mode)} (version ${next.version}). Raise a new request.`;
      // Each open request bound to anything but the new mode is revoked as the caller (0061
      // stamps who and when).
      const invalidated: string[] = [];
      for (const r of open) {
        const t = PullRequestMergeTarget.safeParse(r.target);
        const b = t.success ? boundMergeMode(t.data) : null;
        if (b && b.mode === next.mode && b.version === next.version) continue;
        await trx
          .updateTable('approval_requests')
          .set({
            status: 'revoked',
            revoked_by: ctx.scope.userId,
            revoked_at: new Date(),
            revoke_reason: reason,
          })
          .where('id', '=', r.id)
          .where('status', 'in', ['pending', 'approved'])
          .execute();
        await recordChange(trx, {
          tenantId: ctx.scope.tenantId,
          actorId: ctx.scope.userId,
          correlationId: ctx.correlationId,
          action: 'approval_request.revoked',
          resourceType: 'approval_request',
          resourceId: r.id,
          metadata: {
            action: 'pull_request.merge',
            previousStatus: r.status,
            reason,
            targetDigest: r.target_digest,
            cause: 'repository.merge_mode_updated',
          },
          event: {
            type: 'ApprovalRevoked',
            version: 1,
            payload: { approvalRequestId: r.id, cause: 'merge_mode_changed' },
          },
        });
        invalidated.push(r.id);
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'repository.merge_mode_updated',
        resourceType: 'repository',
        resourceId: repo.id,
        metadata: {
          from: { mode: current.mode, version: current.version },
          to: { mode: next.mode, version: next.version },
          invalidatedRequestIds: invalidated,
        },
        event: {
          type: 'RepositoryMergeModeUpdated',
          version: 1,
          payload: { repositoryId: repo.id, mode: next.mode, version: next.version },
        },
      });
      return { ...next, invalidatedRequestIds: invalidated };
    });
  }

  /** How an approved merge completes: the bound mode against the repository's current one. */
  async forApproval(scope: TenantScope, requestId: string) {
    return withTenantTx(this.db, scope, async (trx): Promise<In<typeof MergeCompletion>> => {
      const r = await trx
        .selectFrom('approval_requests')
        .select(['action', 'target'])
        .where('id', '=', requestId)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.action !== 'pull_request.merge')
        throw new DomainError('conflict', 'Only a pull request merge has a merge mode.');
      const t = PullRequestMergeTarget.parse(r.target);
      const bound = boundMergeMode(t);
      const current = await mergeModeOf(trx, t.repositoryId);
      return {
        pullRequestId: t.pullRequestId,
        repositoryId: t.repositoryId,
        mode: bound.mode,
        boundVersion: bound.version,
        currentMode: current.mode,
        currentVersion: current.version,
        state:
          bound.mode === current.mode && bound.version === current.version ? 'current' : 'stale',
        owner: t.owner,
        repo: t.repo,
        number: t.number,
        headSha: t.headSha,
        baseBranch: t.baseBranch,
        providerUrl: `https://github.com/${encodeURIComponent(t.owner)}/${encodeURIComponent(t.repo)}/pull/${t.number}`,
        requiredChecks: (t.requiredChecks?.runs ?? []).map((x) => ({
          name: x.name,
          appId: x.appId,
          checkRunId: x.checkRunId,
        })),
        providerCiEnforcement: 'unknown',
      };
    });
  }
}
