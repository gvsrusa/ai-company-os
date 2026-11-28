import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { z } from 'zod';
import type {
  PushSubscription,
  PushSubscriptionCreate,
  PushSubscriptionList,
} from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB, ENV } from '../tokens.js';
import type { Env } from '../config/env.js';

type Sub = z.infer<typeof PushSubscription>;
interface Row {
  id: string;
  tenant_id: string;
  endpoint: string;
  kinds: Sub['kinds'];
  created_at: Date;
  updated_at: Date;
}

const toSub = (r: Row): Sub => ({
  id: r.id,
  tenantId: r.tenant_id,
  endpoint: r.endpoint,
  kinds: r.kinds,
  createdAt: r.created_at.toISOString(),
  updatedAt: r.updated_at.toISOString(),
});
const COLUMNS = ['id', 'tenant_id', 'endpoint', 'kinds', 'created_at', 'updated_at'] as const;
/** A person keeps a handful of browsers per tenant; more is a misbehaving client. */
const MAX_PER_USER = 20;

/**
 * A person's browser push subscriptions in one tenant (ADR-0058). RLS limits every statement to
 * the caller's own rows, so another person's subscription is indistinguishable from none (404).
 * The keys are stored for delivery only and never returned.
 */
@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
  ) {}

  async list(scope: TenantScope): Promise<z.infer<typeof PushSubscriptionList>> {
    const rows = await withTenantTx(this.db, scope, (trx) =>
      trx
        .selectFrom('push_subscriptions')
        .select(COLUMNS)
        .where('user_id', '=', scope.userId)
        .orderBy('created_at')
        .orderBy('id')
        .execute(),
    );
    return {
      available: this.env.VAPID !== null,
      publicKey: this.env.VAPID?.publicKey ?? null,
      items: rows.map(toSub),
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
          .set({ p256dh: input.keys.p256dh, auth: input.keys.auth, kinds: input.kinds })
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
          `You already have ${MAX_PER_USER} browsers subscribed here; turn one off first.`,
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
        })
        .onConflict((oc) => oc.columns(['tenant_id', 'user_id', 'endpoint']).doNothing())
        .returning(COLUMNS)
        .executeTakeFirst();
      if (!row) throw new DomainError('conflict', 'This browser was subscribed concurrently.');
      return { created: true, subscription: toSub(row) };
    });
  }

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
