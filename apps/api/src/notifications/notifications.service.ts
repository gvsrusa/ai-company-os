import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type {
  PushSubscription,
  PushSubscriptionCreate,
  PushSubscriptionList,
  PushSubscriptionUpdate,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, ENV } from '../tokens.js';
import type { Env } from '../config/env.js';
import { explainDelivery } from './delivery-explanation.js';

type Sub = z.infer<typeof PushSubscription>;
interface Row {
  id: string;
  tenant_id: string;
  endpoint: string;
  label: string | null;
  kinds: Sub['kinds'];
  created_at: Date;
  updated_at: Date;
}

/**
 * ADR-0141: SHA-256 of the endpoint, base64url. The browser holding the endpoint computes the same
 * digest to mark "this browser"; the list itself never carries endpoint URLs.
 */
export const endpointDigest = (endpoint: string) =>
  createHash('sha256').update(endpoint, 'utf8').digest('base64url');

const toSub = (r: Row): Sub => ({
  id: r.id,
  tenantId: r.tenant_id,
  label: r.label,
  endpointDigest: endpointDigest(r.endpoint),
  kinds: r.kinds,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});
const COLUMNS = [
  'id',
  'tenant_id',
  'endpoint',
  'label',
  'kinds',
  'created_at',
  'updated_at',
] as const;
/** A person keeps a handful of browsers per tenant; more is a misbehaving client. */
const MAX_PER_USER = 20;

/**
 * A person's browser push subscriptions in one tenant (ADR-0058). RLS limits every statement to
 * the caller's own rows, so another person's subscription is indistinguishable from none (404).
 * The keys are stored for delivery only and never returned; nor is the endpoint (ADR-0141).
 */
@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async list(scope: TenantScope): Promise<z.infer<typeof PushSubscriptionList>> {
    const { rows, last } = await withTenantTx(this.db, scope, async (trx) => {
      const rows = await trx
        .selectFrom('push_subscriptions')
        .select(COLUMNS)
        .where('user_id', '=', scope.userId)
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      // ADR-0142: each browser's most recent recorded delivery, by its latest activity (finished,
      // else last attempted, else planned). RLS returns only the caller's own subscriptions'.
      const last = rows.length
        ? await trx
            .selectFrom('push_deliveries')
            .distinctOn('subscription_id')
            .select([
              'subscription_id',
              'kind',
              'status',
              'reason',
              'response_status',
              'attempts',
              'not_before',
              'created_at',
              'finished_at',
              'last_attempt_at',
            ])
            .where(
              'subscription_id',
              'in',
              rows.map((r) => r.id),
            )
            .orderBy('subscription_id')
            .orderBy(sql`coalesce(finished_at, last_attempt_at, created_at)`, 'desc')
            .orderBy('created_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : [];
      return { rows, last: new Map(last.map((d) => [d.subscription_id, d])) };
    });
    return {
      available: this.env.VAPID !== null,
      publicKey: this.env.VAPID?.publicKey ?? null,
      items: rows.map((r) => {
        const d = last.get(r.id);
        return { ...toSub(r), lastDelivery: d ? explainDelivery(d) : null };
      }),
    };
  }

  /** Creates the subscription, or updates the kinds and keys of this browser's existing one. */
  async upsert(
    scope: TenantScope,
    input: z.infer<typeof PushSubscriptionCreate>,
  ): Promise<{ created: boolean; subscription: Sub }> {
    if (!this.env.VAPID)
      throw new DomainError(
        'push_not_configured',
        'Browser notifications are not set up on this deployment (no VAPID keys).',
      );
    return withTenantTx(this.db, scope, async (trx) => {
      const existing = await trx
        .selectFrom('push_subscriptions')
        .select('id')
        .where('user_id', '=', scope.userId)
        .where('endpoint', '=', input.endpoint)
        .forUpdate()
        .executeTakeFirst();
      if (existing) {
        const row = await trx
          .updateTable('push_subscriptions')
          .set({
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            kinds: input.kinds,
            // Omitted keeps this browser's name (ADR-0141).
            ...(input.label !== undefined ? { label: input.label } : {}),
          })
          .where('id', '=', existing.id)
          .returning(COLUMNS)
          .executeTakeFirstOrThrow();
        return { created: false, subscription: toSub(row) };
      }
      const n = await trx
        .selectFrom('push_subscriptions')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('user_id', '=', scope.userId)
        .executeTakeFirstOrThrow();
      if (Number(n.n) >= MAX_PER_USER)
        throw new DomainError(
          'conflict',
          `You already have ${MAX_PER_USER} browsers subscribed here; revoke one under My notification devices first.`,
        );
      const row = await trx
        .insertInto('push_subscriptions')
        .values({
          tenant_id: scope.tenantId,
          user_id: scope.userId,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          kinds: input.kinds,
          label: input.label ?? null,
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'endpoint']).doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      if (!row) throw new DomainError('conflict', 'This browser was subscribed concurrently.');
      return { created: true, subscription: toSub(row) };
    });
  }

  /**
   * ADR-0141: renames one of the caller's own browsers in this tenant. RLS (and the explicit
   * owner filter) make another person's or tenant's subscription indistinguishable from none.
   */
  async relabel(
    scope: TenantScope,
    id: string,
    input: z.infer<typeof PushSubscriptionUpdate>,
  ): Promise<Sub> {
    const row = await withTenantTx(this.db, scope, (trx) =>
      trx
        .updateTable('push_subscriptions')
        .set({ label: input.label })
        .where('id', '=', id)
        .where('user_id', '=', scope.userId)
        .returning(COLUMNS)
        .executeTakeFirst(),
    );
    if (!row) throw new DomainError('not_found', 'The requested resource was not found.');
    return toSub(row);
  }

  /**
   * Revokes one of the caller's own browsers in this tenant (any of them, not only the current
   * one: ADR-0141). Its pending deliveries, backoff retries included, go with it (ON DELETE
   * CASCADE), and the sender re-checks the subscription right before each request.
   */
  async remove(scope: TenantScope, id: string): Promise<void> {
    const r = await withTenantTx(this.db, scope, (trx) =>
      trx
        .deleteFrom('push_subscriptions')
        .where('id', '=', id)
        .where('user_id', '=', scope.userId)
        .executeTakeFirst(),
    );
    if (Number(r.numDeletedRows) === 0)
      throw new DomainError('not_found', 'The requested resource was not found.');
  }
}
