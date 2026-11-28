import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Selectable, Transaction } from 'kysely';
import type { z } from 'zod';
import { ImpactVersionResult } from '@aicos/contracts';
import type {
  ContractEvidence,
  ContractEvidenceException,
  ImpactCheckStaleReason,
  PullRequestImpactInterface,
  PullRequestMergeTarget,
  RepositoryMergePolicy,
} from '@aicos/contracts';
import { DomainError, type ErrorCode } from '@aicos/domain';
import {
  eligibleInterfaces,
  isUniqueViolation,
  latestImpactCheck,
  liveSnapshot,
  MAX_INTERFACES,
  recordedSnapshot,
  requiresContractEvidence,
  snapshotDigest,
  snapshotStaleReasons,
  withTenantTx,
  type ContractEvidenceExceptionsTable,
  type DB as Schema,
  type PullRequestImpactChecksTable,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
type CheckRow = Selectable<PullRequestImpactChecksTable>;
type Result = In<typeof PullRequestImpactInterface>;
type StaleReason = In<typeof ImpactCheckStaleReason>;
type Evidence = In<typeof ContractEvidence>;
type Binding = NonNullable<In<typeof PullRequestMergeTarget>['contractEvidence']>;

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** A check's stored per-version rows (strict), or null when recorded before migration 0052. */
export function storedVersionResults(row: CheckRow) {
  return row.version_results == null
    ? null
    : (row.version_results as unknown[]).map((v) => ImpactVersionResult.parse(v));
}
export { MAX_INTERFACES, eligibleInterfaces };

/** What the check recorded (strictly validated first, as every reader of a check is). */
function recorded(row: CheckRow) {
  storedVersionResults(row);
  return recordedSnapshot(row);
}
const live = liveSnapshot;
const reasons = snapshotStaleReasons;
const digest = snapshotDigest;

/**
 * Why a recorded check no longer describes the pull request and catalog (ADR-0060 point 4, with
 * registered consumers added by ADR-0063). Empty when it still holds.
 */
export async function checkStaleReasons(
  trx: Trx,
  row: CheckRow,
  pr: { head_sha: string; repository_id: string },
): Promise<StaleReason[]> {
  return reasons(recorded(row), await live(trx, pr, row.application_id));
}

/** The stored per-version results with their interface's name (null before migration 0052). */
function versionRows(row: CheckRow) {
  const v = storedVersionResults(row);
  if (!v) return null;
  const names = new Map((row.results as Result[]).map((r) => [r.interfaceId, r.interfaceName]));
  return v.map((x) => ({ ...x, interfaceName: names.get(x.interfaceId) ?? '' }));
}

/** A clean check needs no exception: complete and compatible, or nothing to check. */
const isClean = (row: CheckRow) =>
  row.status === 'no_interfaces' ||
  (row.status === 'complete' && row.compatibility === 'compatible');

const said = (r: string[]) => r.join(', ').replaceAll('_', ' ');

const RESULT_TEXT: Record<string, string> = {
  breaking: 'breaking',
  potentially_breaking: 'potentially breaking',
  unknown: 'unknown',
};

const requiresEvidence = requiresContractEvidence;

async function exceptionFor(trx: Trx, checkId: string) {
  return trx
    .selectFrom('contract_evidence_exceptions')
    .selectAll()
    .where('check_id', '=', checkId)
    .executeTakeFirst();
}

const toException = (
  e: Selectable<ContractEvidenceExceptionsTable>,
): In<typeof ContractEvidenceException> => ({
  id: e.id,
  pullRequestId: e.pull_request_id,
  checkId: e.check_id,
  headSha: e.head_sha,
  compatibility: e.compatibility,
  reason: e.reason,
  recordedBy: e.recorded_by,
  createdAt: e.created_at.toISOString(),
});

async function prRow(trx: Trx, pullRequestId: string, companyId?: string) {
  let q = trx
    .selectFrom('pull_requests')
    .select(['id', 'company_id', 'repository_id', 'head_sha', 'number'])
    .where('id', '=', pullRequestId);
  if (companyId) q = q.where('company_id', '=', companyId);
  return q.executeTakeFirst();
}

const latestCheck = latestImpactCheck;

// ------------------------------------------------------------------ merge approval hooks
export type MergeEvidenceVerdict =
  { ok: true } | { ok: false; code: ErrorCode; error: string; final: boolean };

/**
 * Re-checks a merge target's contract evidence at decision and execution. `final` is true when
 * the request can never pass (stale or unbound evidence: a new request is needed); false when a
 * recorded exception would let it pass.
 */
export async function verifyMergeEvidence(
  trx: Trx,
  target: In<typeof PullRequestMergeTarget>,
): Promise<MergeEvidenceVerdict> {
  if (!(await requiresEvidence(trx, target.repositoryId))) return { ok: true };
  const b = target.contractEvidence;
  if (!b)
    return {
      ok: false,
      code: 'contract_evidence_required',
      error:
        'This repository requires contract evidence for merge, and this request was raised without it. Run an impact check and raise a new request.',
      final: true,
    };
  const pr = await prRow(trx, target.pullRequestId);
  const row = await trx
    .selectFrom('pull_request_impact_checks')
    .selectAll()
    .where('id', '=', b.checkId)
    .where('pull_request_id', '=', target.pullRequestId)
    .executeTakeFirst();
  const then = row ? recorded(row) : null;
  const stale =
    !pr || !row || !then || digest(then) !== b.evidenceDigest
      ? null
      : reasons(then, await live(trx, pr, row.application_id));
  if (!row || stale === null || stale.length)
    return {
      ok: false,
      code: 'contract_evidence_stale',
      error: `The impact check this merge is bound to no longer describes the pull request (${said(stale ?? ['evidence_changed'])}). Run the check again and raise a new request.`,
      final: true,
    };
  if (isClean(row) || (await exceptionFor(trx, row.id))) return { ok: true };
  return {
    ok: false,
    code: 'contract_evidence_required',
    error: `The impact check this merge is bound to is ${RESULT_TEXT[row.compatibility ?? 'unknown']}. An owner or admin must record an exception for that check before this merge.`,
    final: false,
  };
}

// ------------------------------------------------------------------ service
interface Ctx {
  scope: TenantScope;
  role: string;
  correlationId: string;
}
const manager = (role: string) => role === 'owner' || role === 'admin';

/**
 * Contract evidence before a protected merge (ADR-0063): the per-repository policy, the evidence
 * state of a pull request or of a merge approval, and audited exceptions for non-clean checks.
 */
@Injectable()
export class ContractEvidenceService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private async repository(trx: Trx, repositoryId: string) {
    const repo = await trx
      .selectFrom('repositories')
      .select(['id', 'company_id', 'application_id'])
      .where('id', '=', repositoryId)
      .executeTakeFirst();
    if (!repo) throw notFound();
    return repo;
  }

  private async policyView(
    trx: Trx,
    repo: { id: string; application_id: string },
  ): Promise<In<typeof RepositoryMergePolicy>> {
    const row = await trx
      .selectFrom('repository_merge_policies')
      .selectAll()
      .where('repository_id', '=', repo.id)
      .executeTakeFirst();
    const contracts = await eligibleInterfaces(trx, repo.application_id, repo.id);
    return {
      repositoryId: repo.id,
      requireContractEvidence: row?.require_contract_evidence ?? false,
      registeredContracts: contracts.length,
      version: row?.version ?? 0,
      updatedBy: row?.updated_by ?? null,
      updatedAt: row ? row.updated_at.toISOString() : null,
    };
  }

  async policy(scope: TenantScope, repositoryId: string) {
    return withTenantTx(this.db, scope, async (trx) =>
      this.policyView(trx, await this.repository(trx, repositoryId)),
    );
  }

  /** Sets the policy (owners and admins). If-Match "0" while none is stored. */
  async putPolicy(ctx: Ctx, repositoryId: string, expected: number, require: boolean) {
    if (!manager(ctx.role))
      throw new DomainError('forbidden', 'Only an owner or admin can change merge policy.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const repo = await this.repository(trx, repositoryId);
      const current = await this.policyView(trx, repo);
      if (current.version !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (require && current.registeredContracts === 0)
        throw new DomainError(
          'conflict',
          'No interface has a registered contract source in this repository; there is nothing for contract evidence to cover.',
        );
      if (current.version === 0)
        await trx
          .insertInto('repository_merge_policies')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: repo.company_id,
            repository_id: repo.id,
            require_contract_evidence: require,
            updated_by: ctx.scope.userId,
          })
          .execute();
      else {
        const r = await trx
          .updateTable('repository_merge_policies')
          .set({
            require_contract_evidence: require,
            updated_by: ctx.scope.userId,
            updated_at: new Date(),
          })
          .where('repository_id', '=', repo.id)
          .where('version', '=', expected)
          .executeTakeFirst();
        if (Number(r.numUpdatedRows) !== 1)
          throw new DomainError(
            'precondition_failed',
            'If-Match does not match the current version.',
          );
      }
      const next = await this.policyView(trx, repo);
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'repository.merge_policy_updated',
        resourceType: 'repository',
        resourceId: repo.id,
        metadata: {
          from: current.version,
          to: next.version,
          requireContractEvidence: require,
          previously: current.requireContractEvidence,
        },
        event: {
          type: 'RepositoryMergePolicyUpdated',
          version: 1,
          payload: { repositoryId: repo.id, requireContractEvidence: require },
        },
      });
      return next;
    });
  }

  private async evaluate(
    trx: Trx,
    role: string,
    pr: { id: string; repository_id: string; head_sha: string },
    row: CheckRow | undefined,
    bound: Binding | undefined | 'latest',
  ): Promise<Evidence> {
    const required = await requiresEvidence(trx, pr.repository_id);
    const exception = row ? await exceptionFor(trx, row.id) : undefined;
    let stale: StaleReason[] = [];
    if (row) {
      stale = await checkStaleReasons(trx, row, pr);
      // A bound digest that does not match its check cannot be trusted as evidence.
      if (
        bound !== 'latest' &&
        bound &&
        digest(recorded(row)) !== bound.evidenceDigest &&
        !stale.length
      )
        stale = ['interfaces_changed'];
    }
    const state: Evidence['state'] = !row
      ? required
        ? 'missing'
        : 'not_required'
      : !required
        ? 'not_required'
        : stale.length
          ? 'stale'
          : isClean(row)
            ? 'clean'
            : exception
              ? 'excepted'
              : 'exception_required';
    return {
      pullRequestId: pr.id,
      repositoryId: pr.repository_id,
      required,
      state,
      check: row
        ? {
            id: row.id,
            headSha: row.head_sha,
            status: row.status,
            compatibility: row.compatibility,
            createdAt: row.created_at.toISOString(),
            versions: versionRows(row),
          }
        : null,
      staleReasons: stale,
      exception: exception ? toException(exception) : null,
      canRecordException: manager(role) && !!row && !stale.length && !isClean(row) && !exception,
    };
  }

  /** The evidence state of a pull request's latest impact check. */
  async forPullRequest(ctx: Pick<Ctx, 'scope' | 'role'>, pullRequestId: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const pr = await prRow(trx, pullRequestId);
      if (!pr) throw notFound();
      return this.evaluate(trx, ctx.role, pr, await latestCheck(trx, pr.id), 'latest');
    });
  }

  /** The evidence state of the check a merge approval request is bound to. */
  async forApproval(ctx: Pick<Ctx, 'scope' | 'role'>, requestId: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const r = await trx
        .selectFrom('approval_requests')
        .select(['action', 'target'])
        .where('id', '=', requestId)
        .executeTakeFirst();
      if (!r) throw notFound();
      if (r.action !== 'pull_request.merge')
        throw new DomainError('conflict', 'Only a pull request merge carries contract evidence.');
      const t = r.target as In<typeof PullRequestMergeTarget>;
      const pr = await prRow(trx, t.pullRequestId);
      if (!pr) throw notFound();
      const row = t.contractEvidence
        ? await trx
            .selectFrom('pull_request_impact_checks')
            .selectAll()
            .where('id', '=', t.contractEvidence.checkId)
            .where('pull_request_id', '=', pr.id)
            .executeTakeFirst()
        : undefined;
      return this.evaluate(trx, ctx.role, pr, row, t.contractEvidence);
    });
  }

  /**
   * Records an exception for one exact, fresh, non-clean impact check (owners and admins). It is
   * separate from any approval and never changes; one per check.
   */
  async recordException(ctx: Ctx, pullRequestId: string, checkId: string, reason: string) {
    if (!manager(ctx.role))
      throw new DomainError('forbidden', 'Only an owner or admin can record a contract exception.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const pr = await prRow(trx, pullRequestId);
      if (!pr) throw notFound();
      const row = await trx
        .selectFrom('pull_request_impact_checks')
        .selectAll()
        .where('id', '=', checkId)
        .where('pull_request_id', '=', pr.id)
        .executeTakeFirst();
      if (!row) throw notFound();
      if (isClean(row))
        throw new DomainError('conflict', 'This impact check is clean; it needs no exception.');
      const stale = await checkStaleReasons(trx, row, pr);
      if (stale.length)
        throw new DomainError(
          'contract_evidence_stale',
          `This impact check no longer describes the pull request (${said(stale)}). Run the check again and record the exception for the new result.`,
        );
      let e: Selectable<ContractEvidenceExceptionsTable>;
      try {
        e = await trx
          .insertInto('contract_evidence_exceptions')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: pr.company_id,
            pull_request_id: pr.id,
            check_id: row.id,
            reason,
            recorded_by: ctx.scope.userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      } catch (err) {
        if (isUniqueViolation(err))
          throw new DomainError(
            'conflict',
            'An exception is already recorded for this impact check.',
          );
        throw err;
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'pull_request.contract_exception_recorded',
        resourceType: 'pull_request',
        resourceId: pr.id,
        metadata: {
          exceptionId: e.id,
          checkId: row.id,
          headSha: e.head_sha,
          status: row.status,
          compatibility: e.compatibility,
          reason,
        },
        event: {
          type: 'ContractEvidenceExceptionRecorded',
          version: 1,
          payload: { pullRequestId: pr.id, checkId: row.id, exceptionId: e.id },
        },
      });
      return toException(e);
    });
  }
}
