import type { Transaction } from 'kysely';
import type { z } from 'zod';
import type { DeploymentStatusReads } from '@aicos/contracts';
import type { DB as Schema } from '@aicos/database';
import type { DeploymentRow } from './promotion.js';

/**
 * The trace's view of the platform's own reads of a GitHub deployment (ADR-0089): null for a
 * deployment GitHub does not record. Before the first read the fields are empty.
 */
export async function deploymentStatusReads(
  trx: Transaction<Schema>,
  d: DeploymentRow,
): Promise<z.infer<typeof DeploymentStatusReads>> {
  if (d.provider !== 'github' || !d.external_id) return null;
  const r = await trx
    .selectFrom('deployment_status_reads')
    .select([
      'last_read_at',
      'last_trigger',
      'last_result',
      'last_detail',
      'failures',
      'prompted_at',
      'next_read_at',
    ])
    .where('deployment_id', '=', d.id)
    .executeTakeFirst();
  const live = d.status === 'in_progress';
  return {
    lastReadAt: r?.last_read_at?.toISOString() ?? null,
    trigger: r?.last_trigger ?? null,
    result: r?.last_result ?? null,
    detail: r?.last_detail ?? null,
    consecutiveFailures: r?.failures ?? 0,
    prompted: live && !!r?.prompted_at,
    nextReadAt: live && r ? r.next_read_at.toISOString() : null,
  };
}
