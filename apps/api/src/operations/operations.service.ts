import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type {
  ApprovalItem,
  AuditEventPage,
  OperationsSummary,
  ReconciliationResult,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import type { CursorCodec } from '../common/cursor.js';
import { recordChange } from '../audit/record.js';
import { EngineeringService } from '../engineering/engineering.service.js';
import { ApprovalsService } from '../approvals/approvals.service.js';

type Item = z.infer<typeof ApprovalItem>;
const iso = (d: Date) => d.toISOString();
const WINDOW_DAYS = 7;
const RECONCILE_LIMIT = 50;
/** Open PRs observed longer ago than this are re-read during reconciliation. */
const PR_STALE_MS = 60 * 60_000;
/** Repositories observed longer ago than this are re-verified. */
const REPO_STALE_MS = 24 * 60 * 60_000;

/**
 * Operations read models (M6): the approval center, the audit trail, the operations summary, and
 * on-demand provider reconciliation. Everything here is derived from authoritative records;
 * nothing is estimated or invented.
 */
@Injectable()
export class OperationsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(EngineeringService) private readonly eng: EngineeringService,
    @Inject(ApprovalsService) private readonly gated: ApprovalsService,
  ) {}

  /** Every pending human decision in the tenant, newest first (OPS-003). */
  async approvals(scope: TenantScope, role: Role): Promise<Item[]> {
    const manager = can(role, 'reuse.decide');
    const mine = (by: string | null) => by === scope.userId;
    return withTenantTx(this.db, scope, async (trx) => {
      const items: Item[] = [];
      const proposals = await trx
        .selectFrom('change_proposals as p')
        .innerJoin('interfaces as i', 'i.id', 'p.interface_id')
        .innerJoin('interface_versions as b', 'b.id', 'p.baseline_version_id')
        .select([
          'p.id',
          'p.company_id',
          'p.interface_id',
          'p.application_id',
          'p.compatibility',
          'p.candidate_semantic_version',
          'p.status',
          'p.proposed_by',
          'p.created_at',
          'i.name',
          'b.semantic_version',
        ])
        .where('p.status', '=', 'pending_review')
        .execute();
      for (const p of proposals)
        items.push({
          kind: 'change_proposal',
          id: p.id,
          companyId: p.company_id,
          title: `${p.name} ${p.semantic_version} → ${p.candidate_semantic_version}`,
          detail: `Change assessed as ${p.compatibility.replace(/_/g, ' ')}`,
          state: p.status,
          requestedBy: p.proposed_by,
          requestedAt: iso(p.created_at),
          canDecide: manager && !mine(p.proposed_by),
          subject: { interfaceId: p.interface_id, applicationId: p.application_id, taskId: null },
        });

      const grants = await trx
        .selectFrom('access_grants as g')
        .innerJoin('applications as a', 'a.id', 'g.consumer_application_id')
        .innerJoin('interfaces as i', 'i.id', 'g.interface_id')
        .select([
          'g.id',
          'g.company_id',
          'g.consumer_application_id',
          'g.interface_id',
          'g.operations',
          'g.environment',
          'g.status',
          'g.requested_by',
          'g.created_at',
          'a.name as consumer',
          'i.name as iface',
        ])
        .where('g.status', '=', 'requested')
        .execute();
      for (const g of grants)
        items.push({
          kind: 'access_grant',
          id: g.id,
          companyId: g.company_id,
          title: `${g.consumer} → ${g.iface} (${g.environment})`,
          detail: g.operations.join(', '),
          state: g.status,
          requestedBy: g.requested_by,
          requestedAt: iso(g.created_at),
          canDecide: manager && !mine(g.requested_by),
          subject: {
            interfaceId: g.interface_id,
            applicationId: g.consumer_application_id,
            taskId: null,
          },
        });

      const caps = await trx
        .selectFrom('capability_requests')
        .select([
          'id',
          'company_id',
          'title',
          'state',
          'requested_by',
          'created_at',
          'provider_application_id',
          'consumer_application_id',
        ])
        .where('state', 'in', [
          'submitted',
          'triage',
          'provider_review',
          'published',
          'consumer_integration',
        ])
        .execute();
      for (const c of caps) {
        const verification = c.state === 'published' || c.state === 'consumer_integration';
        items.push({
          kind: verification ? 'capability_verification' : 'capability_decision',
          id: c.id,
          companyId: c.company_id,
          title: c.title,
          detail: verification
            ? 'Delivered by the provider; the consumer team must verify it.'
            : `Waiting for the provider team (${c.state.replace(/_/g, ' ')})`,
          state: c.state,
          requestedBy: c.requested_by,
          requestedAt: iso(c.created_at),
          canDecide: verification ? can(role, 'catalog.write') : manager && !mine(c.requested_by),
          subject: {
            interfaceId: null,
            applicationId: verification ? c.consumer_application_id : c.provider_application_id,
            taskId: null,
          },
        });
      }

      const reviews = await trx
        .selectFrom('tasks')
        .select(['id', 'company_id', 'title', 'state', 'created_by', 'updated_at'])
        .where('state', '=', 'in_review')
        .execute();
      for (const t of reviews)
        items.push({
          kind: 'task_review',
          id: t.id,
          companyId: t.company_id,
          title: t.title,
          detail: 'Agent work is waiting for a human review.',
          state: t.state,
          requestedBy: null,
          requestedAt: iso(t.updated_at),
          canDecide: can(role, 'task.review'),
          subject: { interfaceId: null, applicationId: null, taskId: t.id },
        });

      // Gated high-risk actions (ADR-0033): pending decisions, and approvals awaiting execution.
      items.push(...(await this.gated.centerItems(trx, { scope, role })));

      return items.sort((a, b) => b.requestedAt.localeCompare(a.requestedAt));
    });
  }

  async audit(
    scope: TenantScope,
    cursors: CursorCodec,
    limit: number,
    cursor: string | undefined,
  ): Promise<z.infer<typeof AuditEventPage>> {
    const listScope = `audit:${scope.tenantId}`;
    const after = cursor ? cursors.decode(listScope, cursor) : undefined;
    const rows = await withTenantTx(this.db, scope, (trx) => {
      let q = trx
        .selectFrom('audit_events')
        .selectAll()
        .select(sql<string>`created_at::text`.as('cursor_ts'));
      if (after)
        q = q.where(sql<boolean>`(created_at, id) < (${after.ts}::timestamptz, ${after.id}::uuid)`);
      return q
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(limit + 1)
        .execute();
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        id: r.id,
        actorType: r.actor_type,
        actorId: r.actor_id,
        action: r.action,
        resourceType: r.resource_type,
        resourceId: r.resource_id,
        correlationId: r.correlation_id,
        metadata: r.event_metadata as Record<string, unknown>,
        createdAt: iso(r.created_at),
      })),
      nextCursor:
        rows.length > limit && last
          ? cursors.encode(listScope, { ts: last.cursor_ts, id: last.id })
          : null,
    };
  }

  /** Run health, usage attributed to projects, and integration freshness (OPS-002). */
  async summary(scope: TenantScope, role: Role): Promise<z.infer<typeof OperationsSummary>> {
    const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
    const pending = (await this.approvals(scope, role)).length;
    return withTenantTx(this.db, scope, async (trx) => {
      const byState = await trx
        .selectFrom('agent_runs')
        .select(['state', sql<number>`count(*)::int`.as('n')])
        .where('created_at', '>=', since)
        .groupBy('state')
        .execute();
      const failures = await trx
        .selectFrom('agent_runs')
        .select(['id', 'task_id', 'failure_reason', 'ended_at'])
        .where('state', '=', 'failed')
        .where('created_at', '>=', since)
        .orderBy('created_at', 'desc')
        .limit(10)
        .execute();
      const usage = await trx
        .selectFrom('agent_runs as r')
        .innerJoin('projects as p', 'p.id', 'r.project_id')
        .select([
          'r.project_id',
          'p.name',
          sql<number>`count(*)::int`.as('runs'),
          sql<number>`coalesce(sum((r.usage->>'steps')::int), 0)::int`.as('steps'),
          sql<number>`coalesce(sum((r.usage->>'toolCalls')::int), 0)::int`.as('tool_calls'),
          sql<number>`coalesce(sum((r.usage->>'promptTokens')::bigint), 0)::int`.as('prompt'),
          sql<number>`coalesce(sum((r.usage->>'completionTokens')::bigint), 0)::int`.as(
            'completion',
          ),
          // Integer micro-dollars; float8 keeps the sum exact well past any realistic window.
          sql<number>`coalesce(sum((r.usage->>'costMicros')::bigint), 0)::float8`.as('cost'),
        ])
        .where('r.created_at', '>=', since)
        .groupBy(['r.project_id', 'p.name'])
        .orderBy('p.name')
        .execute();
      const prs = await trx
        .selectFrom('pull_requests')
        .select([
          sql<number>`count(*) FILTER (WHERE needs_refresh)::int`.as('stale'),
          sql<Date | null>`min(observed_at) FILTER (WHERE state = 'open')`.as('oldest'),
        ])
        .executeTakeFirstOrThrow();
      const repos = await trx
        .selectFrom('repositories')
        .select([
          sql<number>`count(*) FILTER (WHERE verification_status = 'unverified')::int`.as(
            'unverified',
          ),
          sql<number>`count(*) FILTER (WHERE verification_status = 'unreachable')::int`.as(
            'unreachable',
          ),
        ])
        .executeTakeFirstOrThrow();
      const hooks = await trx
        .selectFrom('webhook_deliveries')
        .select(sql<number>`count(*)::int`.as('n'))
        .where('received_at', '>=', new Date(Date.now() - 86_400_000))
        .executeTakeFirstOrThrow();
      return {
        windowDays: WINDOW_DAYS,
        runsByState: Object.fromEntries(byState.map((r) => [r.state, r.n])),
        recentFailures: failures.map((f) => ({
          runId: f.id,
          taskId: f.task_id,
          reason: f.failure_reason,
          endedAt: f.ended_at ? iso(f.ended_at) : null,
        })),
        usageByProject: usage.map((u) => ({
          projectId: u.project_id,
          projectName: u.name,
          runs: u.runs,
          steps: u.steps,
          toolCalls: u.tool_calls,
          promptTokens: u.prompt,
          completionTokens: u.completion,
          costMicros: u.cost,
        })),
        pendingApprovals: pending,
        integrations: {
          pullRequestsNeedingRefresh: prs.stale,
          openPullRequestsOldestObservation: prs.oldest ? iso(new Date(prs.oldest)) : null,
          repositoriesUnverified: repos.unverified,
          repositoriesUnreachable: repos.unreachable,
          webhookDeliveriesLastDay: hooks.n,
        },
        generatedAt: iso(new Date()),
      };
    });
  }

  /**
   * Provider reconciliation for one company (SAD §12.3): re-reads pull requests that a webhook
   * invalidated or that have not been observed recently, and re-verifies repositories whose
   * observation is stale. Each item succeeds or fails on its own; failures are reported, not hidden.
   */
  async reconcile(
    ctx: { scope: TenantScope; correlationId: string },
    companyId: string,
  ): Promise<z.infer<typeof ReconciliationResult>> {
    const { prs, repos } = await withTenantTx(this.db, ctx.scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw new DomainError('not_found', 'The requested resource was not found.');
      const prs = await trx
        .selectFrom('pull_requests')
        .select('id')
        .where('company_id', '=', companyId)
        .where((eb) =>
          eb.or([
            eb('needs_refresh', '=', true),
            eb.and([
              eb('state', '=', 'open'),
              eb('observed_at', '<', new Date(Date.now() - PR_STALE_MS)),
            ]),
          ]),
        )
        .orderBy('observed_at')
        .limit(RECONCILE_LIMIT)
        .execute();
      const repos = await trx
        .selectFrom('repositories')
        .select(['id', 'connection_id'])
        .where('company_id', '=', companyId)
        .where('connection_id', 'is not', null)
        .where((eb) =>
          eb.or([
            eb('observed_at', 'is', null),
            eb('observed_at', '<', new Date(Date.now() - REPO_STALE_MS)),
          ]),
        )
        .orderBy('observed_at')
        .limit(RECONCILE_LIMIT)
        .execute();
      return { prs, repos };
    });
    const message = (e: unknown) =>
      (e instanceof DomainError || e instanceof Error ? e.message : 'unknown error').slice(0, 300);
    const out: z.infer<typeof ReconciliationResult> = {
      pullRequests: { checked: prs.length, refreshed: 0, failed: [] },
      repositories: { checked: repos.length, verified: 0, unreachable: 0, failed: [] },
    };
    for (const p of prs) {
      try {
        await this.eng.refreshPullRequest(ctx, p.id);
        out.pullRequests.refreshed += 1;
      } catch (e) {
        out.pullRequests.failed.push({ id: p.id, error: message(e) });
      }
    }
    for (const r of repos) {
      try {
        // connection_id is non-null by the query above.
        const v = await this.eng.verifyRepository(ctx, r.id, r.connection_id as string);
        if (v.verificationStatus === 'verified') out.repositories.verified += 1;
        else out.repositories.unreachable += 1;
      } catch (e) {
        out.repositories.failed.push({ id: r.id, error: message(e) });
      }
    }
    await withTenantTx(this.db, ctx.scope, (trx) =>
      recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'reconciliation.ran',
        resourceType: 'company',
        resourceId: companyId,
        metadata: {
          pullRequests: { ...out.pullRequests, failed: out.pullRequests.failed.length },
          repositories: { ...out.repositories, failed: out.repositories.failed.length },
        },
        event: { type: 'ReconciliationRan', version: 1, payload: { companyId } },
      }),
    );
    return out;
  }
}
