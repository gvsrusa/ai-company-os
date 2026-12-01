import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { ReuseCandidateList, ReuseProposal, ReuseProposalCreate } from '@aicos/contracts';
import { DomainError, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import { ApprovalsService } from '../approvals/approvals.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
  role: Role;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** pg_trgm similarity of requested outcomes at or above which two requests are related (CAP-014). */
export const REUSE_SIMILARITY = 0.45;
/** Most recent requests compared pairwise for reuse candidates. */
const REUSE_WINDOW = 300;

/**
 * Portfolio-level reuse (CAP-014): finds recurring needs spread across provider applications and
 * records proposals to consolidate them into one capability. A proposal takes effect only through
 * an `architecture.reuse` approval decided by someone other than the proposer (ADR-0033).
 */
@Injectable()
export class PortfolioService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
  ) {}

  private async company(trx: Trx, companyId: string) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
  }

  /**
   * Groups (connected by pairwise outcome similarity ≥ 0.45) of at least three requests that
   * reach at least two provider applications: the same need is being built more than once.
   */
  async candidates(scope: TenantScope, companyId: string): Promise<In<typeof ReuseCandidateList>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const pairs = await sql<{ a: string; b: string; s: number }>`
        WITH recent AS (
          SELECT id, requested_outcome FROM capability_requests
           WHERE company_id = ${companyId} AND state NOT IN ('cancelled', 'expired')
           ORDER BY created_at DESC, id DESC LIMIT ${REUSE_WINDOW})
        SELECT x.id AS a, y.id AS b, extensions.similarity(x.requested_outcome, y.requested_outcome) AS s
          FROM recent x JOIN recent y ON x.id < y.id
         WHERE extensions.similarity(x.requested_outcome, y.requested_outcome) >= ${REUSE_SIMILARITY}`.execute(
        trx,
      );
      const parent = new Map<string, string>();
      const find = (x: string): string => {
        const p = parent.get(x) ?? x;
        if (p === x) return x;
        const r = find(p);
        parent.set(x, r);
        return r;
      };
      for (const { a, b } of pairs.rows) {
        const ra = find(a);
        const rb = find(b);
        if (ra !== rb) parent.set(ra < rb ? rb : ra, ra < rb ? ra : rb);
      }
      const members = new Map<string, string[]>();
      for (const id of new Set(pairs.rows.flatMap((p) => [p.a, p.b]))) {
        const r = find(id);
        members.set(r, [...(members.get(r) ?? []), id]);
      }
      const ids = [...members.values()].filter((m) => m.length >= 3).flat();
      const rows = ids.length
        ? await trx
            .selectFrom('capability_requests')
            .select([
              'id',
              'title',
              'requested_outcome',
              'state',
              'provider_application_id',
              'consumer_application_id',
              'created_at',
            ])
            .where('id', 'in', ids)
            .orderBy('created_at')
            .orderBy('id')
            .execute()
        : [];
      const groups = [];
      for (const m of members.values()) {
        const reqs = rows.filter((r) => m.includes(r.id));
        const providers = [...new Set(reqs.map((r) => r.provider_application_id))].sort();
        if (reqs.length < 3 || providers.length < 2) continue;
        const inGroup = new Set(m);
        const sims = pairs.rows
          .filter((p) => inGroup.has(p.a) && inGroup.has(p.b))
          .map((p) => Number(p.s));
        groups.push({
          requests: reqs.map((r) => ({
            id: r.id,
            title: r.title,
            requestedOutcome: r.requested_outcome,
            state: r.state,
            providerApplicationId: r.provider_application_id,
            consumerApplicationId: r.consumer_application_id,
          })),
          providerApplicationIds: providers,
          consumerApplicationIds: [...new Set(reqs.map((r) => r.consumer_application_id))].sort(),
          minSimilarity: Math.round(Math.min(...sims) * 1000) / 1000,
        });
      }
      groups.sort(
        (x, y) =>
          y.requests.length - x.requests.length ||
          (x.requests[0]?.id ?? '').localeCompare(y.requests[0]?.id ?? ''),
      );
      return { threshold: REUSE_SIMILARITY, groups };
    });
  }

  private async views(trx: Trx, ids: string[]): Promise<In<typeof ReuseProposal>[]> {
    if (!ids.length) return [];
    const rows = await trx
      .selectFrom('reuse_proposals as p')
      .leftJoin('approval_requests as a', 'a.id', 'p.approval_request_id')
      .selectAll('p')
      .select('a.status as approval_status')
      .where('p.id', 'in', ids)
      .orderBy('p.created_at', 'desc')
      .orderBy('p.id', 'desc')
      .execute();
    const links = await trx
      .selectFrom('reuse_proposal_requests')
      .select(['proposal_id', 'request_id'])
      .where('proposal_id', 'in', ids)
      .execute();
    return rows.map((p) => ({
      id: p.id,
      companyId: p.company_id,
      requestIds: links
        .filter((l) => l.proposal_id === p.id)
        .map((l) => l.request_id)
        .sort(),
      rationale: p.rationale,
      proposedOwnerProjectId: p.proposed_owner_project_id,
      status: p.status,
      approvalRequestId: p.approval_request_id,
      approvalStatus: p.approval_status ?? null,
      proposedBy: p.proposed_by,
      acceptedAt: p.accepted_at ? p.accepted_at.toISOString() : null,
      version: p.version,
      createdAt: p.created_at.toISOString(),
    }));
  }

  async listProposals(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const ids = await trx
        .selectFrom('reuse_proposals')
        .select('id')
        .where('company_id', '=', companyId)
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(100)
        .execute();
      return {
        items: await this.views(
          trx,
          ids.map((r) => r.id),
        ),
      };
    });
  }

  /** Records a proposal and raises its `architecture.reuse` approval as the proposer. */
  async propose(ctx: Ctx, companyId: string, input: In<typeof ReuseProposalCreate>, trx: Trx) {
    await this.company(trx, companyId);
    const found = await trx
      .selectFrom('capability_requests')
      .select('id')
      .where('id', 'in', input.requestIds)
      .where('company_id', '=', companyId)
      .execute();
    if (found.length !== input.requestIds.length) throw notFound();
    const owner = await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', input.proposedOwnerProjectId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!owner) throw notFound();
    const id = randomUUID();
    await trx
      .insertInto('reuse_proposals')
      .values({
        id,
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        rationale: input.rationale,
        proposed_owner_project_id: owner.id,
        approval_request_id: null,
        proposed_by: ctx.scope.userId,
        accepted_at: null,
      })
      .execute();
    for (const requestId of input.requestIds)
      await trx
        .insertInto('reuse_proposal_requests')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          proposal_id: id,
          request_id: requestId,
        })
        .execute();
    const approval = await this.approvals.create(trx, ctx, companyId, {
      action: 'architecture.reuse',
      target: { reuseProposalId: id },
      reason: input.rationale.slice(0, 2000),
      evidenceIds: [],
    });
    await trx
      .updateTable('reuse_proposals')
      .set({ approval_request_id: approval.id })
      .where('id', '=', id)
      .execute();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'reuse_proposal.created',
      resourceType: 'reuse_proposal',
      resourceId: id,
      metadata: {
        requestIds: input.requestIds,
        proposedOwnerProjectId: owner.id,
        approvalRequestId: approval.id,
      },
      event: {
        type: 'ReuseProposed',
        version: 1,
        payload: { proposalId: id, approvalRequestId: approval.id },
      },
    });
    const [view] = await this.views(trx, [id]);
    if (!view) throw new Error('reuse proposal view is empty');
    return view;
  }
}
