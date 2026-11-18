import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ConnectionToolPolicy,
  DataExportRequest,
  EventDelivery,
  EventRedelivery,
  EventSubscription,
  EventSubscriptionCreate,
} from '@aicos/contracts';
import { DB_QUERY_ROW_CAP, DomainError, readOnlyStatementProblem, type Role } from '@aicos/domain';
import { runReadOnlyQuery } from '@aicos/integrations';
import {
  withTenantTx,
  type DB as Schema,
  type EventSubscriptionsTable,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, SECRET_STORE } from '../tokens.js';
import type { SecretStore } from '../secrets/secret-store.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import { ApprovalsService } from '../approvals/approvals.service.js';
import { credentialFor, netPolicyFor, outboundMessage, toConnection } from './connectors.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface Ctx {
  scope: TenantScope;
  role: Role;
  correlationId: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;

const NO_DELIVERIES = { delivered: 0, failed: 0, deadLettered: 0 };
const toSubscription = (
  s: Selectable<EventSubscriptionsTable>,
  counts: { delivered: number; failed: number; deadLettered: number },
): In<typeof EventSubscription> => ({
  id: s.id,
  companyId: s.company_id,
  name: s.name,
  eventTypes: s.event_types,
  targetUrl: s.target_url,
  secretRef: s.secret_ref,
  status: s.status,
  deliveries: counts,
  version: s.version,
  createdAt: iso(s.created_at),
  revokedAt: s.revoked_at ? iso(s.revoked_at) : null,
});

/**
 * Integration lifecycle beyond create/verify (INT-001), the read-only database connector and
 * approved exports (INT-007), and event subscriptions (INT-012). ADR-0036.
 */
@Injectable()
export class IntegrationsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
  ) {}

  private audit(
    trx: Trx,
    ctx: Ctx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version: 1, payload: { id, ...metadata } },
    });
  }

  private async connection(trx: Trx, id: string, lock = false) {
    let q = trx.selectFrom('connections').selectAll().where('id', '=', id);
    if (lock) q = q.forUpdate();
    const c = await q.executeTakeFirst();
    if (!c) throw notFound();
    return c;
  }

  // ------------------------------------------------------------------ lifecycle (INT-001)
  async revokeConnection(ctx: Ctx, id: string, expected: number) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const c = await this.connection(trx, id, true);
      if (c.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (c.status === 'revoked')
        throw new DomainError('conflict', 'This connection is already revoked.');
      const row = await trx
        .updateTable('connections')
        .set({ status: 'revoked', revoked_at: new Date(), revoked_by: ctx.scope.userId })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'connection.revoked',
        'connection',
        id,
        { provider: row.provider, alias: row.alias },
        'ConnectionRevoked',
      );
      return toConnection(row);
    });
  }

  /** Marks discovered MCP tools read-only (risk `read`); every other tool stays `high`. */
  async setToolPolicy(
    ctx: Ctx,
    id: string,
    expected: number,
    input: In<typeof ConnectionToolPolicy>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const c = await this.connection(trx, id, true);
      if (c.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (c.provider !== 'mcp')
        throw new DomainError('conflict', 'Only MCP connections have a tool policy.');
      if (c.status === 'revoked') throw new DomainError('conflict', 'This connection is revoked.');
      const known = new Set(c.discovered_tools.map((t) => t.name));
      const unknown = input.readOnlyTools.filter((t) => !known.has(t));
      if (unknown.length)
        throw new DomainError(
          'validation_failed',
          'Only discovered tools can be marked read-only.',
          {
            errors: unknown.map((t) => ({
              path: 'readOnlyTools',
              message: `${t} was not discovered`,
            })),
          },
        );
      const readOnly = [...new Set(input.readOnlyTools)].sort();
      const row = await trx
        .updateTable('connections')
        .set({ read_only_tools: readOnly })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'connection.tool_policy_set',
        'connection',
        id,
        { readOnlyTools: readOnly },
        'ConnectionToolPolicySet',
      );
      return toConnection(row);
    });
  }

  // ------------------------------------------------------------------ read-only connector (INT-007)
  async query(ctx: Ctx, id: string, query: string) {
    const problem = readOnlyStatementProblem(query);
    if (problem)
      throw new DomainError('validation_failed', `The query is not allowed: ${problem}.`, {
        errors: [{ path: 'query', message: problem }],
      });
    const c = await withTenantTx(this.db, ctx.scope, (trx) => this.connection(trx, id));
    if (c.provider !== 'postgres')
      throw new DomainError('conflict', 'Only database connections can be queried.');
    if (c.status !== 'active')
      throw new DomainError(
        'conflict',
        `The connection is ${c.status}; verify an active connection first.`,
      );
    const token = await credentialFor(this.secrets, c, { scope: ctx.scope });
    if (!token) throw new DomainError('conflict', 'The connection has no credential.');
    let r;
    try {
      r = await runReadOnlyQuery({
        connectionString: token,
        query,
        policy: netPolicyFor(c, this.env.LOOPBACK_INTEGRATIONS),
      });
    } catch (e) {
      const msg = outboundMessage(e, [token]);
      if (msg !== null) throw new DomainError('conflict', msg);
      throw e;
    }
    // Reading external data is audited (who read what, how much), never the data itself.
    await withTenantTx(this.db, ctx.scope, (trx) =>
      this.audit(
        trx,
        ctx,
        'connection.queried',
        'connection',
        id,
        { queryDigest: sha(query.trim()), rows: r.rows.length, truncated: r.truncated },
        'ConnectionQueried',
      ),
    );
    return { ...r, rowCap: DB_QUERY_ROW_CAP };
  }

  /** Raises a `data.export` approval request; the CSV is produced only when it is executed. */
  async requestExport(trx: Trx, ctx: Ctx, id: string, input: In<typeof DataExportRequest>) {
    const c = await this.connection(trx, id);
    return this.approvals.create(trx, ctx, c.company_id, {
      action: 'data.export',
      target: { connectionId: id, query: input.query },
      reason: input.reason,
      evidenceIds: [],
    });
  }

  // ------------------------------------------------------------------ event subscriptions (INT-012)
  private async counts(trx: Trx, ids: string[]) {
    const out = new Map<string, { delivered: number; failed: number; deadLettered: number }>();
    for (const id of ids) out.set(id, { delivered: 0, failed: 0, deadLettered: 0 });
    if (!ids.length) return out;
    const rows = await trx
      .selectFrom('event_deliveries')
      .select(['subscription_id', 'outcome'])
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('subscription_id', 'in', ids)
      .groupBy(['subscription_id', 'outcome'])
      .execute();
    for (const r of rows) {
      const c = out.get(r.subscription_id);
      if (!c) continue;
      const n = Number(r.n);
      if (r.outcome === 'delivered') c.delivered = n;
      else if (r.outcome === 'failed') c.failed = n;
      else c.deadLettered = n;
    }
    return out;
  }

  async createSubscription(
    trx: Trx,
    ctx: Ctx,
    companyId: string,
    input: In<typeof EventSubscriptionCreate>,
  ) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
    // Its own env namespace, operator-shared refs, or an active vault: secret of this company.
    await this.secrets.assertUsable(trx, ctx.scope.tenantId, companyId, [
      ['secretRef', input.secretRef],
    ]);
    const u = new URL(input.targetUrl);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !loopback)
      throw new DomainError('validation_failed', 'Event targets must use https.', {
        errors: [{ path: 'targetUrl', message: 'must be https' }],
      });
    if (loopback && !this.env.LOOPBACK_INTEGRATIONS)
      throw new DomainError(
        'validation_failed',
        'Loopback event targets are disabled on this deployment.',
        {
          errors: [
            {
              path: 'targetUrl',
              message: 'loopback targets are disabled (ALLOW_LOOPBACK_INTEGRATION_TARGETS)',
            },
          ],
        },
      );
    const row = await trx
      .insertInto('event_subscriptions')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: companyId,
        name: input.name,
        event_types: input.eventTypes,
        target_url: input.targetUrl,
        secret_ref: input.secretRef,
        created_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'event_subscription.created',
      'event_subscription',
      row.id,
      { eventTypes: row.event_types, targetUrl: row.target_url, secretRef: row.secret_ref },
      'EventSubscriptionCreated',
    );
    return toSubscription(row, { delivered: 0, failed: 0, deadLettered: 0 });
  }

  async listSubscriptions(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('companies')
          .select('id')
          .where('id', '=', companyId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('event_subscriptions')
        .selectAll()
        .where('company_id', '=', companyId)
        .orderBy('created_at')
        .execute();
      const counts = await this.counts(
        trx,
        rows.map((r) => r.id),
      );
      return { items: rows.map((r) => toSubscription(r, counts.get(r.id) ?? NO_DELIVERIES)) };
    });
  }

  async revokeSubscription(ctx: Ctx, id: string, expected: number) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const s = await trx
        .selectFrom('event_subscriptions')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!s) throw notFound();
      if (s.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (s.status === 'revoked')
        throw new DomainError('conflict', 'This subscription is already revoked.');
      const row = await trx
        .updateTable('event_subscriptions')
        .set({ status: 'revoked', revoked_at: new Date(), revoked_by: ctx.scope.userId })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'event_subscription.revoked',
        'event_subscription',
        id,
        {},
        'EventSubscriptionRevoked',
      );
      return toSubscription(row, (await this.counts(trx, [id])).get(id) ?? NO_DELIVERIES);
    });
  }

  async deliveries(scope: TenantScope, id: string): Promise<{ items: In<typeof EventDelivery>[] }> {
    return withTenantTx(this.db, scope, async (trx) => {
      const s = await trx
        .selectFrom('event_subscriptions')
        .select('id')
        .where('id', '=', id)
        .executeTakeFirst();
      if (!s) throw notFound();
      const list = await trx
        .selectFrom('event_deliveries')
        .selectAll()
        .where('subscription_id', '=', id)
        .orderBy('attempted_at', 'desc')
        .limit(100)
        .execute();
      return {
        items: list.map((d) => ({
          id: d.id,
          eventId: d.event_id,
          eventType: d.event_type,
          round: d.round,
          attempt: d.attempt,
          outcome: d.outcome,
          responseStatus: d.response_status,
          error: d.error,
          durationMs: d.duration_ms,
          attemptedAt: iso(d.attempted_at),
        })),
      };
    });
  }

  /**
   * Starts a new delivery round for a dead-lettered event (INT-012, ADR-0048). The database
   * checks the same rules (guard trigger) and queues the event for the relay again.
   */
  async redeliver(
    trx: Trx,
    ctx: Ctx,
    subscriptionId: string,
    eventId: string,
  ): Promise<In<typeof EventRedelivery>> {
    const s = await trx
      .selectFrom('event_subscriptions')
      .selectAll()
      .where('id', '=', subscriptionId)
      .forUpdate()
      .executeTakeFirst();
    if (!s) throw notFound();
    if (s.status !== 'active')
      throw new DomainError('conflict', 'A revoked subscription receives no more deliveries.');
    const latest = await trx
      .selectFrom('event_deliveries')
      .select(['round', 'outcome'])
      .where('subscription_id', '=', subscriptionId)
      .where('event_id', '=', eventId)
      .orderBy('round', 'desc')
      .orderBy('attempt', 'desc')
      .executeTakeFirst();
    if (!latest) throw notFound();
    const queued = await trx
      .selectFrom('event_redeliveries')
      .select('round')
      .where('subscription_id', '=', subscriptionId)
      .where('event_id', '=', eventId)
      .where('round', '>', latest.round)
      .executeTakeFirst();
    if (queued)
      throw new DomainError(
        'conflict',
        'A redelivery of this event is already waiting for the relay.',
      );
    if (latest.outcome !== 'dead_lettered')
      throw new DomainError(
        'conflict',
        latest.outcome === 'delivered'
          ? 'This event was delivered; there is nothing to retry.'
          : 'This event is still being retried automatically.',
      );
    if (latest.round >= 20)
      throw new DomainError('conflict', 'This event was already redelivered the maximum 19 times.');
    const row = await trx
      .insertInto('event_redeliveries')
      .values({
        tenant_id: ctx.scope.tenantId,
        company_id: s.company_id,
        subscription_id: subscriptionId,
        event_id: eventId,
        round: latest.round + 1,
        requested_by: ctx.scope.userId,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'event_delivery.redelivery_requested',
      'event_subscription',
      subscriptionId,
      { eventId, round: row.round },
      'EventRedeliveryRequested',
    );
    return {
      id: row.id,
      subscriptionId,
      eventId,
      round: row.round,
      requestedBy: row.requested_by,
      requestedAt: iso(row.requested_at),
    };
  }
}
