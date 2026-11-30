import type { Kysely } from 'kysely';
import { queueLinkPath } from '@aicos/contracts';
import { can } from '@aicos/authz';
import type { Role } from '@aicos/domain';
import {
  knowledgeReopenedEpisode,
  undecidedCorrections,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';

/** ADR-0186: the notification tag: one per corrected version on a device (a later episode replaces it). */
export const knowledgeReopenedTag = (knowledgeId: string) => `knowledge_reopened:${knowledgeId}`;

/**
 * ADR-0186: where an "Accepted work reopened" alert still points for its subscriber now, or null
 * once it is obsolete. Read as the subscriber (RLS as them), with the very statement the
 * `knowledge_correction` work-queue item uses (ADR-0181), narrowed to the acceptances whose
 * receipt names them as reviewer. Current only while: their role may decide (`task.write`); the
 * version's whole lineage is readable by them (a restricted version or successor hides it); at
 * least one of their acceptances, whose own reviewed run received the version and which predates
 * the correction, has no decision for the current correction; and that correction (the lineage
 * head and its invalidation) is still the one the delivery's episode names. The path opens the
 * version's undecided rows (all of them: teammates may resolve them too). No title is read into
 * the alert.
 */
export async function knowledgeReopenedAlert(
  db: Kysely<Schema>,
  scope: TenantScope,
  role: Role,
  d: { record_id: string; episode: string },
): Promise<{ path: string; companyName: string } | null> {
  if (!can(role, 'task.write')) return null;
  return withTenantTx(db, scope, async (trx) => {
    const [c] = await undecidedCorrections(trx, scope.tenantId, {
      knowledgeId: d.record_id,
      reviewerId: scope.userId,
    });
    if (!c || c.outstanding < 1 || knowledgeReopenedEpisode(c) !== d.episode) return null;
    const company = await trx
      .selectFrom('companies')
      .select('name')
      .where('id', '=', c.company_id)
      .executeTakeFirst();
    if (!company) return null;
    return {
      path: queueLinkPath(
        scope.tenantId,
        {
          resource: 'knowledge',
          id: c.knowledge_id,
          tab: null,
          anchor: 'accepted_work',
          companyId: c.company_id,
        },
        c.knowledge_id,
      ),
      companyName: company.name,
    };
  });
}
