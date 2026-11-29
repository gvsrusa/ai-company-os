import type { Transaction } from 'kysely';
import type { DB } from '@aicos/database';
import type { PullRequestInfo } from '@aicos/integrations';
import type { ActorCtx } from '../common/actor-tx.js';

type PrState = 'open' | 'closed' | 'merged';

/**
 * ADR-0116: the tracked pull request's stored state, locked until the transaction ends, so the
 * write that follows and the state change it may record compare against exactly this row.
 */
export async function lockPullRequestState(trx: Transaction<DB>, id: string) {
  return trx
    .selectFrom('pull_requests')
    .select(['id', 'company_id', 'state', 'observed_at'])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst();
}

/**
 * ADR-0116: appends one observed state change when GitHub reported a state other than the one
 * stored (`previous`, from {@link lockPullRequestState} in the same transaction). Nothing is
 * recorded when the state is unchanged. Merge facts are kept only for a merge.
 */
export async function recordPullRequestState(
  trx: Transaction<DB>,
  ctx: ActorCtx,
  previous: { id: string; company_id: string; state: PrState },
  live: Pick<PullRequestInfo, 'state' | 'headSha' | 'mergeCommitSha' | 'mergedAt' | 'mergedBy'>,
  observedAt: Date,
  via: 'refresh' | 'approved_merge',
): Promise<void> {
  if (previous.state === live.state) return;
  const merged = live.state === 'merged';
  const mergedAt = merged && live.mergedAt ? new Date(live.mergedAt) : null;
  await trx
    .insertInto('pull_request_state_changes')
    .values({
      tenant_id: ctx.scope.tenantId,
      company_id: previous.company_id,
      pull_request_id: previous.id,
      from_state: previous.state,
      to_state: live.state,
      observed_at: observedAt,
      provider_head_sha: live.headSha,
      provider_merge_commit_sha: merged ? live.mergeCommitSha : null,
      provider_merged_at: mergedAt && !Number.isNaN(mergedAt.getTime()) ? mergedAt : null,
      provider_merged_by: merged ? (live.mergedBy ?? null) : null,
      via,
      actor_type: ctx.actorType === 'service' ? 'service' : 'human',
      actor_id: ctx.scope.userId,
    })
    .execute();
}
