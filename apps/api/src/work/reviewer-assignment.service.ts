import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely } from 'kysely';
import type { z } from 'zod';
import type { ReviewerAssignment, ReviewerCandidates } from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, TERMINAL_TASK_STATES, type Role } from '@aicos/domain';
import { withTenantTx, type DB as Schema, type TenantScope } from '@aicos/database';
import { DB } from '../tokens.js';
import { ineligibility, ineligibilityText, REVIEW_ROLES } from '../common/review-authority.js';

type Candidates = z.infer<typeof ReviewerCandidates>;
type Assignment = z.infer<typeof ReviewerAssignment>;

/**
 * Reviewer eligibility (ADR-0094): who a review may be assigned to (the picker reads exactly the
 * role set the assignment writes enforce), and whether a task's named reviewer can still decide
 * its review. A reviewer who lost eligibility stays named until a person reassigns the review
 * with the task's version (PATCH /v1/tasks/:id); nothing here changes a task or grants authority.
 */
@Injectable()
export class ReviewerAssignmentService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  async candidates(scope: TenantScope): Promise<Candidates> {
    const roles = [...REVIEW_ROLES];
    const rows = await withTenantTx(this.db, scope, (trx) =>
      sql<{ user_id: string; display_name: string; role: Candidates['roles'][number] }>`
        SELECT user_id, display_name, role FROM auth.tenant_members()
         WHERE state = 'active' AND role = ANY(${roles}::text[])
         ORDER BY display_name, user_id`.execute(trx),
    );
    return {
      roles,
      items: rows.rows.map((r) => ({
        userId: r.user_id,
        displayName: r.display_name,
        role: r.role,
      })),
    };
  }

  async assignment(scope: TenantScope, role: Role, taskId: string): Promise<Assignment> {
    return withTenantTx(this.db, scope, async (trx) => {
      const t = await trx
        .selectFrom('tasks')
        .select(['id', 'version', 'state', 'reviewer_user_id'])
        .where('id', '=', taskId)
        .executeTakeFirst();
      if (!t) throw new DomainError('not_found', 'The requested resource was not found.');
      const m = t.reviewer_user_id
        ? await trx
            .selectFrom('memberships')
            .select(['role', 'state'])
            .where('user_id', '=', t.reviewer_user_id)
            .executeTakeFirst()
        : undefined;
      const reason = t.reviewer_user_id ? ineligibility(m) : null;
      const open = !TERMINAL_TASK_STATES.includes(t.state);
      // The update's own rule: once named, only the reviewer or an owner/admin hands it on.
      const mayReassign =
        open &&
        can(role, 'task.write') &&
        (!t.reviewer_user_id ||
          t.reviewer_user_id === scope.userId ||
          role === 'owner' ||
          role === 'admin');
      return {
        taskId: t.id,
        taskVersion: t.version,
        taskState: t.state,
        reviewerUserId: t.reviewer_user_id,
        status: !t.reviewer_user_id ? 'none' : reason ? 'ineligible' : 'eligible',
        reason,
        detail: reason ? `The named reviewer ${ineligibilityText(reason, m?.role)}.` : null,
        mayReassign,
        observedAt: new Date().toISOString(),
      };
    });
  }
}
