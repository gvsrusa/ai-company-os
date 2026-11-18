import type { Transaction } from 'kysely';
import type { DB } from '@aicos/database';

export interface ChangeRecord {
  tenantId: string;
  actorId: string;
  /** `service` for the tenant's service principal (withServiceTx); default `human`. */
  actorType?: 'human' | 'service';
  correlationId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  /** Non-sensitive change summary. Never tokens, secrets or free-form request dumps. */
  metadata: Record<string, unknown>;
  event: { type: string; version: number; payload: Record<string, unknown> };
}

/**
 * Appends the audit event and the outbox event in the caller's transaction, so the business
 * change, its audit trail and its integration event commit or roll back together (SAD §6.4).
 */
export async function recordChange(trx: Transaction<DB>, c: ChangeRecord): Promise<void> {
  await trx
    .insertInto('audit_events')
    .values({
      tenant_id: c.tenantId,
      actor_type: c.actorType ?? 'human',
      actor_id: c.actorId,
      action: c.action,
      resource_type: c.resourceType,
      resource_id: c.resourceId,
      correlation_id: c.correlationId,
      event_metadata: JSON.stringify(c.metadata),
    })
    .execute();
  await trx
    .insertInto('outbox_events')
    .values({
      tenant_id: c.tenantId,
      event_type: c.event.type,
      aggregate_type: c.resourceType,
      aggregate_id: c.resourceId,
      aggregate_version: c.event.version,
      payload: JSON.stringify({
        ...c.event.payload,
        correlationId: c.correlationId,
        actorId: c.actorId,
      }),
    })
    .execute();
}
