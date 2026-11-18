import { createHash } from 'node:crypto';
import type { z } from 'zod';
import {
  ArchitectureReuseRequest,
  ArchitectureReuseTarget,
  RetireExceptionRequest,
  RetireExceptionTarget,
} from '@aicos/contracts';
import { DEFAULT_APPROVAL_POLICY, DomainError } from '@aicos/domain';
import type { ApprovalActionDef } from '../approvals/actions.js';
import { parseTarget } from '../approvals/targets.js';
import { retireExceptionTarget } from './lifecycle.service.js';

type In<T extends z.ZodType> = z.infer<T>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const sha = (s: string) => `sha256:${createHash('sha256').update(s, 'utf8').digest('hex')}`;

// ------------------------------------------------------------------ architecture.reuse (CAP-014)
type ReuseTarget = In<typeof ArchitectureReuseTarget>;

/**
 * Accepts a reuse proposal. Only its proposer raises the approval, so the approvals registry's
 * "requester never decides" rule means the proposer can never approve their own proposal.
 */
export const architectureReuse: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,

  async resolve(trx, ctx, companyId, raw) {
    const input = parseTarget(ArchitectureReuseRequest, raw);
    const p = await trx
      .selectFrom('reuse_proposals')
      .selectAll()
      .where('id', '=', input.reuseProposalId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!p) throw notFound();
    if (p.status !== 'proposed')
      throw new DomainError('conflict', `This reuse proposal is already ${p.status}.`);
    if (p.proposed_by !== ctx.scope.userId)
      throw new DomainError(
        'forbidden',
        'Only the person who proposed the reuse asks for its approval.',
      );
    const requests = await trx
      .selectFrom('reuse_proposal_requests')
      .select('request_id')
      .where('proposal_id', '=', p.id)
      .execute();
    const target: ReuseTarget = {
      reuseProposalId: p.id,
      proposedOwnerProjectId: p.proposed_owner_project_id,
      requestIds: requests.map((r) => r.request_id).sort(),
      rationaleSha256: sha(p.rationale),
    };
    return target;
  },

  title(raw) {
    const t = raw as ReuseTarget;
    return `Consolidate ${t.requestIds.length} capability requests into one shared capability`;
  },

  async execute({ trx, companyId, requestId }, raw) {
    const t = ArchitectureReuseTarget.parse(raw);
    const p = await trx
      .selectFrom('reuse_proposals')
      .selectAll()
      .where('id', '=', t.reuseProposalId)
      .where('company_id', '=', companyId)
      .forUpdate()
      .executeTakeFirst();
    if (!p) return { kind: 'failed', error: 'The reuse proposal no longer exists.' };
    if (p.status !== 'proposed')
      return { kind: 'failed', error: `The reuse proposal is already ${p.status}.` };
    const requests = (
      await trx
        .selectFrom('reuse_proposal_requests')
        .select('request_id')
        .where('proposal_id', '=', p.id)
        .execute()
    )
      .map((r) => r.request_id)
      .sort();
    if (
      p.proposed_owner_project_id !== t.proposedOwnerProjectId ||
      sha(p.rationale) !== t.rationaleSha256 ||
      requests.join() !== t.requestIds.join()
    )
      return { kind: 'failed', error: 'The reuse proposal changed after approval.' };
    await trx
      .updateTable('reuse_proposals')
      .set({ status: 'accepted', accepted_at: new Date(), approval_request_id: requestId })
      .where('id', '=', p.id)
      .execute();
    const result = {
      reuseProposalId: p.id,
      status: 'accepted',
      proposedOwnerProjectId: p.proposed_owner_project_id,
      requests: requests.length,
    };
    return {
      kind: 'executed',
      result,
      evidence: { origin: 'platform:reuse-proposal', artifactUri: null, summary: result },
    };
  },
};

// ------------------------------------------------------------------ contract.retire_exception (CAP-015)
type RetireTarget = In<typeof RetireExceptionTarget>;
const sameList = (a: string[], b: string[]) => a.join() === [...b].sort().join();

/**
 * Lets a deprecated version retire although named consumers did not migrate. The target binds
 * the version and exactly the consumers left behind; retirement checks for an executed approval
 * of that exact digest, so any change in who is left behind needs a new approval.
 */
export const contractRetireException: ApprovalActionDef = {
  defaultPolicy: DEFAULT_APPROVAL_POLICY,

  async resolve(trx, _ctx, companyId, raw) {
    const input = parseTarget(RetireExceptionRequest, raw);
    const v = await trx
      .selectFrom('interface_versions')
      .select(['id', 'lifecycle'])
      .where('id', '=', input.interfaceVersionId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!v) throw notFound();
    if (v.lifecycle !== 'deprecated')
      throw new DomainError(
        'conflict',
        `Only a deprecated version can get a retirement exception (this one is ${v.lifecycle}).`,
      );
    const target = await retireExceptionTarget(trx, v.id);
    if (!target.unmigratedConsumerApplicationIds.length)
      throw new DomainError(
        'conflict',
        'Every consumer has migrated; retire the version without an exception.',
      );
    return target;
  },

  title(raw) {
    const t = raw as RetireTarget;
    return `Retire interface version ${t.interfaceVersionId.slice(0, 8)} with ${t.unmigratedConsumerApplicationIds.length} consumer(s) not migrated`;
  },

  async execute({ trx, companyId, requestId }, raw) {
    const t = RetireExceptionTarget.parse(raw);
    const v = await trx
      .selectFrom('interface_versions')
      .select(['id', 'lifecycle'])
      .where('id', '=', t.interfaceVersionId)
      .where('company_id', '=', companyId)
      .executeTakeFirst();
    if (!v || v.lifecycle !== 'deprecated')
      return {
        kind: 'failed',
        error: `The version is ${v?.lifecycle ?? 'gone'}; the exception applies to a deprecated version only.`,
      };
    const live = await retireExceptionTarget(trx, v.id);
    if (!sameList(t.unmigratedConsumerApplicationIds, live.unmigratedConsumerApplicationIds))
      return {
        kind: 'failed',
        error:
          'The consumers that have not migrated changed after approval. Request a new exception for the current list.',
      };
    const marked = await trx
      .updateTable('consumer_migrations')
      .set({
        status: 'exception',
        exception_approval_id: requestId,
        status_reason: 'Retirement exception approved',
      })
      .where('interface_version_id', '=', v.id)
      .where('status', 'in', ['pending', 'in_progress'])
      .execute();
    const result = {
      interfaceVersionId: v.id,
      unmigratedConsumerApplicationIds: t.unmigratedConsumerApplicationIds,
      migrationsMarked: marked.reduce((n, r) => n + Number(r.numUpdatedRows), 0),
    };
    return {
      kind: 'executed',
      result,
      evidence: {
        origin: 'platform:contract-retire-exception',
        artifactUri: null,
        summary: result,
      },
    };
  },
};
