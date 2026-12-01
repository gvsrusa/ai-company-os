import type { z } from 'zod';
import { ChangeImplementRequest, ChangeImplementTarget } from '@aicos/contracts';
import { DEFAULT_APPROVAL_POLICY, DomainError } from '@aicos/domain';
import type { ApprovalActionDef } from '../approvals/actions.js';
import { parseTarget } from '../approvals/targets.js';
import { recordChange } from '../audit/record.js';
import { changeContentSha } from './mappers.js';

type In<T extends z.ZodType> = z.infer<T>;
type Target = In<typeof ChangeImplementTarget>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/**
 * `change.implement` (OPS-005, ADR-0041): approves a high-risk change record. The target binds
 * the record, its task and a digest of its summary and plans; executing it moves the draft to
 * approved (the database refuses a high-risk approval without this approved request).
 */
export const changeImplement: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,

  async resolve(trx, _ctx, companyId, raw) {
    const input = parseTarget(ChangeImplementRequest, raw);
    const r = await trx
      .selectFrom('change_records')
      .selectAll()
      .where('id', '=', input.changeRecordId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!r) throw notFound();
    if (r.risk !== 'high')
      throw new DomainError(
        'conflict',
        `A ${r.risk}-risk change is approved directly on the change record, not by request.`,
      );
    if (r.status !== 'draft')
      throw new DomainError('conflict', `This change record is already ${r.status}.`);
    const target: Target = {
      changeRecordId: r.id,
      taskId: r.task_id,
      risk: 'high',
      contentSha256: changeContentSha(r),
    };
    return target;
  },

  title(raw) {
    const t = raw as Target;
    return `Implement high-risk change ${t.changeRecordId.slice(0, 8)}`;
  },

  async execute({ trx, ctx, companyId, requestId }, raw) {
    const t = ChangeImplementTarget.parse(raw);
    const r = await trx
      .selectFrom('change_records')
      .selectAll()
      .where('id', '=', t.changeRecordId)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!r) return { kind: 'failed', error: 'The change record no longer exists.' };
    if (r.status !== 'draft')
      return { kind: 'failed', error: `The change record is already ${r.status}.` };
    if (r.task_id !== t.taskId || changeContentSha(r) !== t.contentSha256)
      return { kind: 'failed', error: 'The change record changed after approval.' };
    const row = await trx
      .updateTable('change_records')
      .set({
        status: 'approved',
        approval_request_id: requestId,
        approved_by: ctx.scope.userId,
        approved_at: new Date(),
      })
      .where('id', '=', r.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action: 'change_record.approved',
      resourceType: 'change_record',
      resourceId: row.id,
      metadata: { taskId: row.task_id, risk: row.risk, approvalRequestId: requestId },
      event: {
        type: 'ChangeRecordApproved',
        version: row.version,
        payload: { id: row.id, status: row.status, approvalRequestId: requestId },
      },
    });
    const result = { changeRecordId: row.id, status: row.status, taskId: row.task_id };
    return {
      kind: 'executed',
      result,
      evidence: { origin: 'platform:change-record', artifactUri: null, summary: result },
    };
  },
};
