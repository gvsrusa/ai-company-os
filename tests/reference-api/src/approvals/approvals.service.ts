import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  ApprovalItem,
  ApprovalPolicy,
  ApprovalPolicyUpdate,
  ApprovalRequest,
  ApprovalRequestCreate,
  ApprovalRequestQuery,
} from '@aicos/contracts';
import {
  APPROVAL_ACTIONS,
  canonicalJson,
  DEFAULT_GATED_ENVIRONMENTS,
  DEFAULT_POLICY_VERSION,
  DomainError,
  roleMeets,
  type ApproverRole,
  type Role,
} from '@aicos/domain';
import {
  isUniqueViolation,
  withTenantTx,
  type ApprovalRequestsTable,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV, GITHUB_CLIENT, SECRET_STORE } from '../tokens.js';
import type { SecretStore } from '../secrets/secret-store.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';
import type { GitHubClientFactory } from '../engineering/engineering.service.js';
import {
  actionDef,
  approvalTitle,
  type ApprovalActionDef,
  type ExecutionOutcome,
} from './actions.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type Row = Selectable<ApprovalRequestsTable>;
export interface Ctx {
  scope: TenantScope;
  role: Role;
  correlationId: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const iso = (d: Date) => d.toISOString();
const digestOf = (target: unknown) =>
  `sha256:${createHash('sha256').update(canonicalJson(target)).digest('hex')}`;
const OPEN = ['pending', 'approved'] as const;
/** Who may withdraw an open request (ADR-0075; the database trigger re-checks it). */
const revoker = (role: string) => role === 'owner' || role === 'admin';

const first = <T>(xs: T[]): T => {
  const x = xs[0];
  if (x === undefined) throw new Error('approval request view is empty');
  return x;
};
/** Rethrows a committed failure, or returns the committed value. */
function settle<T>(c: Committed<T>): NonNullable<T> {
  if (c.error) throw c.error;
  if (c.value === undefined || c.value === null)
    throw new Error('approval transaction returned nothing');
  return c.value;
}

/** A transaction that must commit a state change (expiry, re-baseline, failure) and still fail. */
class Committed<T> {
  constructor(
    readonly value: T | undefined,
    readonly error?: DomainError,
  ) {}
}

interface PolicyView {
  requiredApprovals: number;
  approverRole: ApproverRole;
  expiresAfterHours: number;
  version: number;
  isDefault: boolean;
  updatedAt: Date | null;
  /** deployment.promote only. */
  gatedEnvironments?: string[];
  /** ADR-0050: the requester may decide while no one else holds the approver role. */
  allowSoleApprover: boolean;
}

/**
 * Approval policies and gated high-risk actions (ORG-005, OPS-003, NFR-002; ADR-0033).
 * Every decision and every execution re-checks the request's state, expiry, policy version and
 * separation of duties on the locked row; execution also re-checks the live target.
 */
@Injectable()
export class ApprovalsService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(GITHUB_CLIENT) private readonly githubClient: GitHubClientFactory,
    @Inject(SECRET_STORE) private readonly secrets: SecretStore,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private audit(
    trx: Trx,
    ctx: Pick<Ctx, 'scope' | 'correlationId'>,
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

  private def(action: string): ApprovalActionDef {
    const d = actionDef(action);
    if (!d)
      throw new DomainError(
        'validation_failed',
        `Action ${action.slice(0, 64)} is not a gated action this platform can execute.`,
        {
          errors: [{ path: 'action', message: `must be one of ${APPROVAL_ACTIONS.join(', ')}` }],
        },
      );
    return d;
  }

  private async company(trx: Trx, companyId: string) {
    if (
      !(await trx
        .selectFrom('companies')
        .select('id')
        .where('id', '=', companyId)
        .executeTakeFirst())
    )
      throw notFound();
  }

  // ------------------------------------------------------------------ policies (ORG-005)
  /** The stored policy, or the action's default (version 0). Never writes. */
  async policyFor(trx: Trx, companyId: string, action: string): Promise<PolicyView> {
    const row = await trx
      .selectFrom('approval_policies')
      .selectAll()
      .where('company_id', '=', companyId)
      .where('action', '=', action)
      .executeTakeFirst();
    const gated =
      action === 'deployment.promote'
        ? { gatedEnvironments: [...(row?.gated_environments ?? DEFAULT_GATED_ENVIRONMENTS)] }
        : {};
    if (row)
      return {
        requiredApprovals: row.required_approvals,
        approverRole: row.approver_role,
        expiresAfterHours: row.expires_after_hours,
        version: row.version,
        isDefault: false,
        updatedAt: row.updated_at,
        allowSoleApprover: row.allow_sole_approver,
        ...gated,
      };
    const d = this.def(action).defaultPolicy;
    return {
      ...d,
      version: DEFAULT_POLICY_VERSION,
      isDefault: true,
      updatedAt: null,
      allowSoleApprover: false,
      ...gated,
    };
  }

  private toPolicy(action: string, p: PolicyView): In<typeof ApprovalPolicy> {
    return {
      action,
      requiredApprovals: p.requiredApprovals,
      approverRole: p.approverRole,
      expiresAfterHours: p.expiresAfterHours,
      version: p.version,
      isDefault: p.isDefault,
      updatedAt: p.updatedAt ? iso(p.updatedAt) : null,
      allowSoleApprover: p.allowSoleApprover,
      ...(p.gatedEnvironments
        ? { gatedEnvironments: p.gatedEnvironments as ('development' | 'staging' | 'production')[] }
        : {}),
    };
  }

  async listPolicies(scope: TenantScope, companyId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.company(trx, companyId);
      const items = [];
      for (const action of APPROVAL_ACTIONS)
        items.push(this.toPolicy(action, await this.policyFor(trx, companyId, action)));
      return { items };
    });
  }

  /** Sets a company's policy for one action. If-Match "0" while the default applies. */
  async putPolicy(
    ctx: Ctx,
    companyId: string,
    action: string,
    expected: number,
    input: In<typeof ApprovalPolicyUpdate>,
  ) {
    this.def(action);
    if (input.gatedEnvironments && action !== 'deployment.promote')
      throw new DomainError('validation_failed', 'Only deployment.promote gates environments.', {
        errors: [{ path: 'gatedEnvironments', message: 'only for deployment.promote' }],
      });
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      const current = await this.policyFor(trx, companyId, action);
      if (current.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      const values = {
        required_approvals: input.requiredApprovals,
        approver_role: input.approverRole,
        expires_after_hours: input.expiresAfterHours,
        // Omitted for deployment.promote: production only (the default).
        gated_environments:
          action === 'deployment.promote' ? (input.gatedEnvironments ?? null) : null,
        allow_sole_approver: input.allowSoleApprover ?? false,
        updated_by: ctx.scope.userId,
        updated_at: new Date(),
      };
      if (current.isDefault) {
        const inserted = await trx
          .insertInto('approval_policies')
          .values({ tenant_id: ctx.scope.tenantId, company_id: companyId, action, ...values })
          .onConflict((oc) => oc.columns(['tenant_id', 'company_id', 'action']).doNothing())
          .returning('version')
          .executeTakeFirst();
        if (!inserted)
          throw new DomainError(
            'precondition_failed',
            'If-Match does not match the current version.',
          );
      } else {
        const r = await trx
          .updateTable('approval_policies')
          .set(values)
          .where('company_id', '=', companyId)
          .where('action', '=', action)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1)
          throw new DomainError(
            'precondition_failed',
            'If-Match does not match the current version.',
          );
      }
      const next = await this.policyFor(trx, companyId, action);
      await this.audit(
        trx,
        ctx,
        'approval_policy.updated',
        'company',
        companyId,
        { action, from: current.version, to: next.version, ...input },
        'ApprovalPolicyUpdated',
      );
      return this.toPolicy(action, next);
    });
  }

  // ------------------------------------------------------------------ reads
  private async view(trx: Trx, ctx: Pick<Ctx, 'scope' | 'role'>, rows: Row[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const decisions = await trx
      .selectFrom('approval_decisions')
      .selectAll()
      .where('request_id', 'in', ids)
      .orderBy('created_at')
      .execute();
    const runIds = rows.flatMap((r) => (r.run_id ? [r.run_id] : []));
    const initiators = new Map(
      runIds.length
        ? (
            await trx
              .selectFrom('agent_runs')
              .select(['id', 'initiated_by'])
              .where('id', 'in', runIds)
              .execute()
          ).map((r) => [r.id, r.initiated_by])
        : [],
    );
    const now = Date.now();
    const me = ctx.scope.userId;
    // ADR-0050: which of the caller's own pending requests they may decide as the sole approver.
    const sole = new Set<string>();
    for (const r of rows) {
      const own =
        (r.requested_by_type === 'human' && r.requested_by_id === me) ||
        (r.run_id !== null && initiators.get(r.run_id) === me);
      if (!own || r.status !== 'pending' || !roleMeets(ctx.role, r.approver_role)) continue;
      const policy = await this.policyFor(trx, r.company_id, r.action);
      if (policy.allowSoleApprover && (await this.otherApprovers(trx, r, me)) === 0) sole.add(r.id);
    }
    return rows.map((r): In<typeof ApprovalRequest> => {
      const mine = decisions.filter((d) => d.request_id === r.id);
      const counting = mine.filter((d) => d.policy_version === r.policy_version);
      const live = r.expires_at.getTime() > now;
      const requester = r.requested_by_type === 'human' && r.requested_by_id === me;
      const starter = r.run_id !== null && initiators.get(r.run_id) === me;
      return {
        id: r.id,
        companyId: r.company_id,
        action: r.action,
        title: approvalTitle(r.action, r.target),
        target: r.target as Record<string, unknown>,
        targetDigest: r.target_digest,
        requestedBy: { type: r.requested_by_type, id: r.requested_by_id },
        runId: r.run_id,
        correlationId: r.correlation_id,
        reason: r.reason,
        evidenceIds: r.evidence_ids,
        status: r.status,
        expiresAt: iso(r.expires_at),
        policy: {
          version: r.policy_version,
          requiredApprovals: r.required_approvals,
          approverRole: r.approver_role,
        },
        approvals: new Set(counting.filter((d) => d.decision === 'approved').map((d) => d.actor_id))
          .size,
        decisions: mine.map((d) => ({
          id: d.id,
          actorId: d.actor_id,
          decision: d.decision,
          reason: d.reason,
          soleApprover: d.sole_approver,
          policyVersion: d.policy_version,
          createdAt: iso(d.created_at),
        })),
        execution:
          r.executed_by && r.executed_at
            ? {
                by: r.executed_by,
                at: iso(r.executed_at),
                result: r.execution_result,
                error: r.error,
              }
            : null,
        canDecide:
          r.status === 'pending' &&
          live &&
          roleMeets(ctx.role, r.approver_role) &&
          ((!requester && !starter) || sole.has(r.id)) &&
          !counting.some((d) => d.actor_id === me),
        decideAsSoleApprover: sole.has(r.id),
        canExecute:
          r.status === 'approved' && live && (roleMeets(ctx.role, r.approver_role) || requester),
        revocation:
          r.status === 'revoked' && r.revoked_by && r.revoked_at && r.revoke_reason
            ? { by: r.revoked_by, at: iso(r.revoked_at), reason: r.revoke_reason }
            : null,
        canRevoke: (r.status === 'pending' || r.status === 'approved') && live && revoker(ctx.role),
        version: r.version,
        createdAt: iso(r.created_at),
      };
    });
  }

  async get(ctx: Pick<Ctx, 'scope' | 'role'>, id: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('approval_requests')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!r) throw notFound();
      return first(await this.view(trx, ctx, [r]));
    });
  }

  async list(
    ctx: Pick<Ctx, 'scope' | 'role'>,
    companyId: string,
    q: In<typeof ApprovalRequestQuery>,
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      await this.company(trx, companyId);
      let query = trx
        .selectFrom('approval_requests')
        .selectAll()
        .where('company_id', '=', companyId);
      if (q.status) query = query.where('status', '=', q.status);
      const rows = await query
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(q.limit)
        .execute();
      return { items: await this.view(trx, ctx, rows) };
    });
  }

  /** Open gated actions for the approval center (read model; nothing is written). */
  async centerItems(
    trx: Trx,
    ctx: Pick<Ctx, 'scope' | 'role'>,
    /** ADR-0117: only this request (its decisions, run and policy are the only context read). */
    id?: string,
  ): Promise<In<typeof ApprovalItem>[]> {
    const rows = await trx
      .selectFrom('approval_requests')
      .selectAll()
      .where('status', 'in', [...OPEN])
      .where('expires_at', '>', new Date())
      .$if(id !== undefined, (q) => q.where('id', '=', id ?? ''))
      .execute();
    return (await this.view(trx, ctx, rows)).map((r) => ({
      kind: 'gated_action' as const,
      id: r.id,
      companyId: r.companyId,
      title: r.title,
      detail:
        r.status === 'approved'
          ? 'Approved; waiting for a person to execute it.'
          : `${r.approvals} of ${r.policy.requiredApprovals} approvals (${r.policy.approverRole} or higher); requested by ${r.requestedBy.type === 'agent' ? 'an AI employee' : 'a person'}.`,
      state: r.status,
      requestedBy: r.requestedBy.type === 'human' ? r.requestedBy.id : null,
      requestedAt: r.createdAt,
      canDecide: r.status === 'approved' ? r.canExecute : r.canDecide,
      subject: { interfaceId: null, applicationId: null, taskId: null },
    }));
  }

  // ------------------------------------------------------------------ create
  async create(trx: Trx, ctx: Ctx, companyId: string, input: In<typeof ApprovalRequestCreate>) {
    const def = this.def(input.action);
    await this.company(trx, companyId);
    const target = await def.resolve(trx, ctx, companyId, input.target);
    const evidence = [...new Set(input.evidenceIds)];
    if (evidence.length) {
      const found = await trx
        .selectFrom('evidence_records')
        .select('id')
        .where('company_id', '=', companyId)
        .where('id', 'in', evidence)
        .execute();
      if (found.length !== evidence.length) throw notFound();
    }
    const digest = digestOf(target);
    const policy = await this.policyFor(trx, companyId, input.action);
    // An open request past its expiry blocks nothing: close it first (this is a write path).
    const lapsed = await trx
      .updateTable('approval_requests')
      .set({ status: 'expired' })
      .where('action', '=', input.action)
      .where('target_digest', '=', digest)
      .where('status', 'in', [...OPEN])
      .where('expires_at', '<=', new Date())
      .returning(['id', 'expires_at'])
      .execute();
    for (const l of lapsed)
      await this.audit(
        trx,
        ctx,
        'approval_request.expired',
        'approval_request',
        l.id,
        { expiresAt: iso(l.expires_at), closedBy: 'new request for the same target' },
        'ApprovalExpired',
      );
    let row: Row;
    try {
      row = await trx
        .insertInto('approval_requests')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: companyId,
          action: input.action,
          target: JSON.stringify(target),
          target_digest: digest,
          requested_by_type: 'human',
          requested_by_id: ctx.scope.userId,
          correlation_id: ctx.correlationId,
          reason: input.reason,
          // The database re-derives the snapshot and expiry from the current policy (0014).
          policy_version: policy.version,
          required_approvals: policy.requiredApprovals,
          approver_role: policy.approverRole,
          evidence_ids: evidence,
          expires_at: new Date(Date.now() + policy.expiresAfterHours * 3_600_000),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isUniqueViolation(e))
        throw new DomainError(
          'conflict',
          'An approval request for this exact target is already open.',
        );
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'approval_request.created',
      'approval_request',
      row.id,
      { action: row.action, targetDigest: digest, policyVersion: policy.version },
      'ApprovalRequested',
    );
    return first(await this.view(trx, ctx, [row]));
  }

  // ------------------------------------------------------------------ decisions
  private async lock(trx: Trx, id: string): Promise<Row> {
    const r = await trx
      .selectFrom('approval_requests')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .noWait()
      .executeTakeFirst()
      .catch((e: unknown) => {
        // Another decision or execution holds the row (e.g. a merge in flight).
        if ((e as { code?: string }).code === '55P03')
          throw new DomainError(
            'conflict',
            'Another decision or execution of this request is in progress. Try again shortly.',
          );
        throw e;
      });
    if (!r) throw notFound();
    return r;
  }

  /** Whether the request's snapshot differs from the company's current policy. */
  private drifted(r: Row, p: PolicyView) {
    return (
      r.policy_version !== p.version ||
      r.required_approvals !== p.requiredApprovals ||
      r.approver_role !== p.approverRole
    );
  }

  private async expire(trx: Trx, ctx: Ctx, r: Row) {
    await trx
      .updateTable('approval_requests')
      .set({ status: 'expired' })
      .where('id', '=', r.id)
      .execute();
    await this.audit(
      trx,
      ctx,
      'approval_request.expired',
      'approval_request',
      r.id,
      { expiresAt: iso(r.expires_at) },
      'ApprovalExpired',
    );
    return new DomainError(
      'conflict',
      `This request expired at ${iso(r.expires_at)}. Raise a new one.`,
    );
  }

  /** Adopts the current policy: the request is decided again from zero under the new version. */
  private async rebaseline(trx: Trx, ctx: Ctx, r: Row, p: PolicyView): Promise<Row> {
    const row = await trx
      .updateTable('approval_requests')
      .set({
        status: 'pending',
        policy_version: p.version,
        required_approvals: p.requiredApprovals,
        approver_role: p.approverRole,
      })
      .where('id', '=', r.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit(
      trx,
      ctx,
      'approval_request.policy_changed',
      'approval_request',
      r.id,
      {
        from: r.policy_version,
        to: p.version,
        previousStatus: r.status,
        expiresAt: iso(row.expires_at),
      },
      'ApprovalPolicyReapplied',
    );
    return row;
  }

  private async runStarter(trx: Trx, r: Row) {
    if (!r.run_id) return null;
    return (
      (
        await trx
          .selectFrom('agent_runs')
          .select('initiated_by')
          .where('id', '=', r.run_id)
          .executeTakeFirst()
      )?.initiated_by ?? null
    );
  }

  /**
   * Distinct approvers under the request's policy version who are still active members holding
   * the policy's approver role (a suspended or demoted approver no longer counts).
   */
  private async approvers(trx: Trx, r: Row): Promise<string[]> {
    const roles = (['owner', 'admin', 'member'] as const).filter((x) =>
      roleMeets(x, r.approver_role),
    );
    const rows = await trx
      .selectFrom('approval_decisions as d')
      .innerJoin('memberships as m', (j) =>
        j.onRef('m.tenant_id', '=', 'd.tenant_id').onRef('m.user_id', '=', 'd.actor_id'),
      )
      .select('d.actor_id')
      .distinct()
      .where('d.request_id', '=', r.id)
      .where('d.policy_version', '=', r.policy_version)
      .where('d.decision', '=', 'approved')
      .where('m.state', '=', 'active')
      .where('m.role', 'in', roles)
      .execute();
    return rows.map((x) => x.actor_id);
  }

  /**
   * Active members other than `me` who hold the request's approver role. The sole-approver
   * exception (ADR-0050) applies only while this is zero; the database trigger re-checks it.
   */
  private async otherApprovers(trx: Trx, r: Row, me: string): Promise<number> {
    const roles = (['owner', 'admin', 'member'] as const).filter((x) =>
      roleMeets(x, r.approver_role),
    );
    const row = await trx
      .selectFrom('memberships')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('state', '=', 'active')
      .where('role', 'in', roles)
      .where('user_id', '<>', me)
      .executeTakeFirstOrThrow();
    return Number(row.n);
  }

  private async approvals(trx: Trx, r: Row) {
    return (await this.approvers(trx, r)).length;
  }

  async decide(
    ctx: Ctx,
    id: string,
    expected: number,
    decision: 'approve' | 'reject',
    reason: string,
  ) {
    const out = await withTenantTx(this.db, ctx.scope, async (trx) => {
      let r = await this.lock(trx, id);
      if (r.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (r.status !== 'pending')
        throw new DomainError(
          'conflict',
          `This request is ${r.status}; only a pending request can be decided.`,
        );
      if (r.expires_at.getTime() <= Date.now())
        return new Committed(undefined, await this.expire(trx, ctx, r));
      const policy = await this.policyFor(trx, r.company_id, r.action);
      if (this.drifted(r, policy)) r = await this.rebaseline(trx, ctx, r, policy);
      const me = ctx.scope.userId;
      const requester = r.requested_by_type === 'human' && r.requested_by_id === me;
      const starter = !requester && (await this.runStarter(trx, r)) === me;
      // ADR-0050: a self-decision only when the policy allows it and nobody else could decide.
      const sole =
        (requester || starter) &&
        policy.allowSoleApprover &&
        (await this.otherApprovers(trx, r, me)) === 0;
      if (requester && !sole)
        throw new DomainError('forbidden', 'You raised this request; someone else must decide it.');
      if (starter && !sole)
        throw new DomainError(
          'forbidden',
          'You started the run that asked for this; someone else must decide it.',
        );
      if (!roleMeets(ctx.role, r.approver_role))
        throw new DomainError(
          'forbidden',
          `This request must be decided by an ${r.approver_role} or higher.`,
        );
      const already = await trx
        .selectFrom('approval_decisions')
        .select('id')
        .where('request_id', '=', r.id)
        .where('actor_id', '=', me)
        .where('policy_version', '=', r.policy_version)
        .executeTakeFirst();
      if (already) throw new DomainError('conflict', 'You already decided this request.');
      // The action's own re-check of the live target (e.g. contract evidence, ADR-0063).
      if (decision === 'approve') await this.def(r.action).beforeApprove?.(trx, r.target);
      await trx
        .insertInto('approval_decisions')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          request_id: r.id,
          actor_id: me,
          decision: decision === 'approve' ? 'approved' : 'rejected',
          reason,
          policy_version: r.policy_version,
          sole_approver: sole,
        })
        .execute();
      const count = decision === 'approve' ? await this.approvals(trx, r) : 0;
      const status =
        decision === 'reject' ? 'rejected' : count >= r.required_approvals ? 'approved' : 'pending';
      if (status !== r.status)
        r = await trx
          .updateTable('approval_requests')
          .set({ status })
          .where('id', '=', r.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        `approval_request.${decision === 'approve' ? 'approved' : 'rejected'}`,
        'approval_request',
        r.id,
        {
          status,
          approvals: count,
          required: r.required_approvals,
          policyVersion: r.policy_version,
          reason,
          soleApprover: sole,
        },
        decision === 'approve' ? 'ApprovalGranted' : 'ApprovalRejected',
      );
      return new Committed(first(await this.view(trx, ctx, [r])));
    });
    return settle(out);
  }

  // ------------------------------------------------------------------ execution
  /**
   * Executes an approved request at most once. The row stays locked while the effect runs, so a
   * concurrent attempt waits and then sees the result; a replay of an executed request returns it.
   */
  async execute(ctx: Ctx, id: string, expected: number) {
    const out = await withTenantTx(this.db, ctx.scope, async (trx) => {
      let r = await this.lock(trx, id);
      const me = ctx.scope.userId;
      const requester = r.requested_by_type === 'human' && r.requested_by_id === me;
      if (!roleMeets(ctx.role, r.approver_role) && !requester)
        throw new DomainError(
          'forbidden',
          `Only an ${r.approver_role} or higher, or the person who asked, can execute this.`,
        );
      if (r.status === 'executed') return new Committed(first(await this.view(trx, ctx, [r])));
      if (r.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (r.status !== 'approved')
        throw new DomainError(
          'conflict',
          `This request is ${r.status}; only an approved request can be executed.`,
        );
      if (r.expires_at.getTime() <= Date.now())
        return new Committed(undefined, await this.expire(trx, ctx, r));
      const policy = await this.policyFor(trx, r.company_id, r.action);
      if (this.drifted(r, policy)) {
        await this.rebaseline(trx, ctx, r, policy);
        return new Committed(
          undefined,
          new DomainError(
            'conflict',
            `The approval policy changed after approval (version ${r.policy_version} → ${policy.version}); the request needs approval again.`,
          ),
        );
      }
      const counted = await this.approvers(trx, r);
      if (counted.length < r.required_approvals)
        throw new DomainError(
          'conflict',
          'This request does not have the approvals its policy requires.',
        );
      const def = actionDef(r.action);
      const outcome: ExecutionOutcome =
        digestOf(r.target) !== r.target_digest
          ? {
              kind: 'failed' as const,
              error: 'The stored target does not match its approved digest.',
            }
          : !def
            ? { kind: 'failed' as const, error: `No executor is registered for ${r.action}.` }
            : await def.execute(
                {
                  trx,
                  ctx,
                  companyId: r.company_id,
                  requestId: r.id,
                  approvers: counted,
                  github: this.githubClient,
                  secrets: this.secrets,
                  loopbackIntegrations: this.env.LOOPBACK_INTEGRATIONS,
                },
                r.target,
              );
      const at = new Date();
      if (outcome.kind === 'failed') {
        await trx
          .updateTable('approval_requests')
          .set({ status: 'failed', executed_by: me, executed_at: at, error: outcome.error })
          .where('id', '=', r.id)
          .execute();
        await this.audit(
          trx,
          ctx,
          'approval_request.failed',
          'approval_request',
          r.id,
          { action: r.action, error: outcome.error, originCorrelationId: r.correlation_id },
          'ApprovalExecutionFailed',
        );
        return new Committed(undefined, new DomainError(outcome.code ?? 'conflict', outcome.error));
      }
      const approvers = await this.approvers(trx, r);
      const ev = await trx
        .insertInto('evidence_records')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: r.company_id,
          subject_type: 'approval_request',
          subject_id: r.id,
          evidence_type: 'approval',
          origin: outcome.evidence.origin,
          artifact_uri: outcome.evidence.artifactUri,
          content_sha256: r.target_digest,
          summary: JSON.stringify({
            action: r.action,
            policyVersion: r.policy_version,
            approvers,
            executedBy: me,
            // NFR-011: the request that asked (for an agent, its run's) and the one that executed.
            correlationId: r.correlation_id,
            executionCorrelationId: ctx.correlationId,
            ...outcome.evidence.summary,
          }),
          verifier_id: me,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      r = await trx
        .updateTable('approval_requests')
        .set({
          status: 'executed',
          executed_by: me,
          executed_at: at,
          execution_result: JSON.stringify({ ...outcome.result, evidenceId: ev.id }),
        })
        .where('id', '=', r.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'approval_request.executed',
        'approval_request',
        r.id,
        {
          action: r.action,
          targetDigest: r.target_digest,
          evidenceId: ev.id,
          originCorrelationId: r.correlation_id,
          ...outcome.result,
        },
        'ApprovalExecuted',
      );
      return new Committed(first(await this.view(trx, ctx, [r])));
    });
    return settle(out);
  }

  // ------------------------------------------------------------------ revocation (ADR-0075)
  /**
   * The request row lock, waiting for its holder. An execution holds it while the effect runs, so
   * a revocation that arrives during a merge or promotion waits and then sees what happened.
   */
  private async lockWaiting(trx: Trx, id: string): Promise<Row> {
    await sql`SET LOCAL lock_timeout = '30s'`.execute(trx);
    const r = await trx
      .selectFrom('approval_requests')
      .selectAll()
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst()
      .catch((e: unknown) => {
        if ((e as { code?: string }).code === '55P03')
          throw new DomainError(
            'conflict',
            'An execution of this request is still in progress. Try again shortly.',
          );
        throw e;
      });
    if (!r) throw notFound();
    return r;
  }

  /**
   * Withdraws an open (pending or approved) request so it can never execute (owners and admins).
   * Serialized with execution on the request lock: whichever commits first wins. A revocation that
   * loses sees the closed state and reports it (the attempt is audited); one that wins leaves
   * nothing to execute.
   */
  async revoke(ctx: Ctx, id: string, expected: number, reason: string) {
    if (!revoker(ctx.role))
      throw new DomainError('forbidden', 'Only an owner or admin can revoke an approval request.');
    const out = await withTenantTx(this.db, ctx.scope, async (trx) => {
      let r = await this.lockWaiting(trx, id);
      if (r.status !== 'pending' && r.status !== 'approved') {
        await trx
          .insertInto('audit_events')
          .values({
            tenant_id: ctx.scope.tenantId,
            actor_type: 'human',
            actor_id: ctx.scope.userId,
            action: 'approval_request.revoke_refused',
            resource_type: 'approval_request',
            resource_id: r.id,
            correlation_id: ctx.correlationId,
            event_metadata: JSON.stringify({ status: r.status, reason }),
          })
          .execute();
        const at = r.executed_at ? ` at ${iso(r.executed_at)}` : '';
        return new Committed(
          undefined,
          new DomainError(
            'conflict',
            `This request is already ${r.status}${at}; only a pending or approved request can be revoked.`,
            { etag: `"${r.version}"` },
          ),
        );
      }
      if (r.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (r.expires_at.getTime() <= Date.now())
        return new Committed(undefined, await this.expire(trx, ctx, r));
      const previous = r.status;
      r = await trx
        .updateTable('approval_requests')
        .set({
          status: 'revoked',
          revoked_by: ctx.scope.userId,
          // The database stamps its own time (0061).
          revoked_at: new Date(),
          revoke_reason: reason,
        })
        .where('id', '=', r.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'approval_request.revoked',
        'approval_request',
        r.id,
        { action: r.action, previousStatus: previous, reason, targetDigest: r.target_digest },
        'ApprovalRevoked',
      );
      return new Committed(first(await this.view(trx, ctx, [r])));
    });
    return settle(out);
  }
}
