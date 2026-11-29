import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { ApplicationReleasePolicy, Deployment, StagingEvidence } from '@aicos/contracts';
import { DomainError, roleMeets, type ErrorCode, type Role } from '@aicos/domain';
import {
  isCheckViolation,
  withTenantTx,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import {
  gatedEnvironments,
  lockDeployment,
  toDeployment,
  type DeploymentRow,
  type ReleaseCtx,
} from './promotion.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');

/** The staging evidence an approval binds (ADR-0085). */
export interface StagingBinding {
  deploymentId: string;
  checkId: string;
}

/**
 * Whether a staging deployment is verified evidence now (ADR-0085), decided by the database
 * function shared with the promotion guard (migration 0072): its deciding check, or the problem.
 * With `lock`, the deployment's verification lock is held until the transaction ends, so a check
 * or withdrawal recorded concurrently is ordered before or after this transaction, never inside.
 */
export async function stagingCheck(
  trx: Trx,
  stagingId: string,
  lock: boolean,
): Promise<{ checkId: string | null; problem: string | null }> {
  const r = await sql<{
    check_id: string | null;
    problem: string | null;
  }>`SELECT check_id, problem FROM staging_verified_check(${stagingId}::uuid, ${lock})`.execute(
    trx,
  );
  const row = r.rows[0];
  if (!row) return { checkId: null, problem: 'The staging deployment is not visible.' };
  return { checkId: row.check_id, problem: row.problem };
}

/** Whether the application promotes to production only artifacts verified in staging. */
export async function requiresVerifiedStaging(trx: Trx, applicationId: string): Promise<boolean> {
  const p = await trx
    .selectFrom('application_release_policies')
    .select('require_verified_staging')
    .where('application_id', '=', applicationId)
    .executeTakeFirst();
  return p?.require_verified_staging ?? false;
}

const required = (environment: string) =>
  `This application promotes to ${environment} only an artifact verified in staging. Open the verified staging deployment's trace and use “Promote this verified staging deployment”.`;

/**
 * Why a forward production deployment cannot be promoted on its staging evidence now, or null
 * (ADR-0085). Rollbacks keep their exact historical-production target (ADR-0078) and are not
 * affected. `approved` is the approval's binding (null: none; undefined: no approval involved);
 * it must equal the deployment's. The evaluation takes the staging deployment's verification
 * lock, so call it before anything is sent to a provider.
 */
export async function stagingEvidenceProblem(
  trx: Trx,
  d: DeploymentRow,
  approved?: StagingBinding | null,
): Promise<{ code: ErrorCode; detail: string } | null> {
  if (d.environment !== 'production' || d.rolls_back_deployment_id) return null;
  if (
    approved !== undefined &&
    ((approved?.deploymentId ?? null) !== d.staging_deployment_id ||
      (approved?.checkId ?? null) !== d.staging_check_id)
  )
    return {
      code: 'staging_evidence_stale',
      detail:
        'The approval covers other staging evidence than this deployment carries now. Request a new approval.',
    };
  if (!d.staging_deployment_id || !d.staging_check_id)
    return (await requiresVerifiedStaging(trx, d.application_id))
      ? { code: 'staging_evidence_required', detail: required(d.environment) }
      : null;
  const now = await stagingCheck(trx, d.staging_deployment_id, true);
  if (now.problem)
    return {
      code: 'staging_evidence_stale',
      detail: `The staging evidence no longer holds: ${now.problem} Nothing was sent to a provider.`,
    };
  if (now.checkId !== d.staging_check_id)
    return {
      code: 'staging_evidence_stale',
      detail:
        'The deciding staging check changed after this deployment was bound to it. Review the new check, promote the staging deployment again to bind it, and request a new approval.',
    };
  return null;
}

/**
 * One identifiable invalidation of a promoted production deployment's bound staging evidence
 * (ADR-0089), or null while it holds (or there is none, or the deployment was never promoted).
 * The key names the staging deployment and what invalidated it: the later deciding check, the
 * withdrawn link the bound check relied on, or the staging deployment's status. A later change
 * of the same kind is a new key, so a production check addressing one never covers the next.
 * With `lock` the staging deployment's verification lock is held (see stagingCheck).
 */
export interface StagingInvalidation {
  key: string;
  cause: 'check_superseded' | 'link_withdrawn' | 'staging_not_live';
  reason: string;
  since: Date;
  stagingDeploymentId: string;
  boundCheckId: string;
  decidingCheckId: string | null;
}
export async function stagingInvalidation(
  trx: Trx,
  d: DeploymentRow,
  lock = false,
): Promise<StagingInvalidation | null> {
  if (d.environment !== 'production' || d.status === 'requested') return null;
  const stagingId = d.staging_deployment_id;
  const bound = d.staging_check_id;
  if (!stagingId || !bound) return null;
  const now = await stagingCheck(trx, stagingId, lock);
  if (!now.problem && now.checkId === bound) return null;
  const base = { stagingDeploymentId: stagingId, boundCheckId: bound };
  const staging = await trx
    .selectFrom('deployments')
    .select(['status', 'updated_at'])
    .where('id', '=', stagingId)
    .executeTakeFirst();
  if (!staging) return null;
  if (staging.status !== 'succeeded')
    return {
      ...base,
      key: `${stagingId}:status:${staging.status}`,
      cause: 'staging_not_live',
      reason: now.problem ?? `The staging deployment is ${staging.status.replace('_', ' ')}.`,
      since: staging.updated_at,
      decidingCheckId: null,
    };
  if (now.checkId && now.checkId !== bound) {
    const c = await trx
      .selectFrom('deployment_verifications')
      .select(['outcome', 'created_at', 'corrects_id'])
      .where('id', '=', now.checkId)
      .executeTakeFirstOrThrow();
    const what =
      c.corrects_id === bound
        ? `The staging check it was promoted on was corrected; the correction is ${c.outcome}.`
        : `A later staging check (${c.outcome}) now decides instead of the one it was promoted on.`;
    return {
      ...base,
      key: `${stagingId}:check:${now.checkId}`,
      cause: 'check_superseded',
      reason: now.problem && c.outcome === 'verified' ? `${what} ${now.problem}` : what,
      since: c.created_at,
      decidingCheckId: now.checkId,
    };
  }
  // The bound check still decides but relied on a link that was withdrawn (ADR-0068).
  const w = await trx
    .selectFrom('deployment_verification_evidence as ev')
    .innerJoin('evidence_records as r', (j) =>
      j.onRef('r.tenant_id', '=', 'ev.tenant_id').onRef('r.id', '=', 'ev.evidence_id'),
    )
    .innerJoin('deployment_verification_links as l', (j) =>
      j.onRef('l.tenant_id', '=', 'ev.tenant_id').onRef('l.change_record_id', '=', 'r.subject_id'),
    )
    .innerJoin('deployment_verification_link_withdrawals as wd', (j) =>
      j.onRef('wd.tenant_id', '=', 'l.tenant_id').onRef('wd.link_id', '=', 'l.id'),
    )
    .select(['wd.link_id', 'wd.reason', 'wd.created_at'])
    .where('ev.verification_id', '=', bound)
    .where('r.subject_type', '=', 'change_record')
    .where('l.deployment_id', '=', stagingId)
    .orderBy('wd.created_at', 'desc')
    .orderBy('wd.link_id', 'desc')
    .executeTakeFirst();
  if (w)
    return {
      ...base,
      key: `${stagingId}:withdrawal:${w.link_id}`,
      cause: 'link_withdrawn',
      reason: `A link the staging check relied on was withdrawn: ${w.reason}`,
      since: w.created_at,
      decidingCheckId: null,
    };
  return {
    ...base,
    key: `${stagingId}:check:${now.checkId ?? bound}`,
    cause: 'check_superseded',
    reason: now.problem ?? 'The staging evidence no longer holds.',
    since: staging.updated_at,
    decidingCheckId: now.checkId,
  };
}

/** The production check recorded to address exactly this invalidation, if any (ADR-0089). */
export async function addressedBy(
  trx: Trx,
  deploymentId: string,
  key: string,
): Promise<string | null> {
  const r = await trx
    .selectFrom('deployment_verifications')
    .select('id')
    .where('deployment_id', '=', deploymentId)
    .where('addresses_staging_invalidation', '=', key)
    .orderBy('created_at')
    .orderBy('id')
    .executeTakeFirst();
  return r?.id ?? null;
}

/** What a `deployment.promote` approval binds of a deployment's staging evidence. */
export function stagingBinding(d: DeploymentRow): { stagingEvidence?: StagingBinding } {
  return d.staging_deployment_id && d.staging_check_id
    ? { stagingEvidence: { deploymentId: d.staging_deployment_id, checkId: d.staging_check_id } }
    : {};
}

/**
 * Promotion of the exact artifact verified in staging (ADR-0085): a production deployment derived
 * from a verified staging deployment (repository, revision, build, artifact and digest), bound to
 * it and its deciding check; the opt-in application policy requiring that for forward production
 * releases; and the trace's view of both. Runs under tenant RLS: another tenant's ids are 404.
 */
@Injectable()
export class StagingPromotionService {
  constructor(@Inject(DB) private readonly db: Kysely<Schema>) {}

  private audit(
    trx: Trx,
    ctx: ReleaseCtx,
    action: string,
    type: string,
    id: string,
    metadata: Record<string, unknown>,
    event: string,
    version = 1,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: type,
      resourceId: id,
      metadata,
      event: { type: event, version, payload: { id, ...metadata } },
    });
  }

  /**
   * "Promote this verified staging deployment": requests (or, when one is already requested from
   * it, re-binds) the production deployment of exactly its artifact. Refused unless it is verified
   * evidence now. 201 when created, 200 when an existing request is returned or re-bound.
   */
  async promoteVerified(
    trx: Trx,
    ctx: ReleaseCtx,
    stagingId: string,
  ): Promise<{ status: 200 | 201; body: In<typeof Deployment> }> {
    const s = await trx
      .selectFrom('deployments')
      .selectAll()
      .where('id', '=', stagingId)
      .executeTakeFirst();
    if (!s) throw notFound();
    if (s.environment !== 'staging')
      throw new DomainError(
        'conflict',
        `This deployment is to ${s.environment}; only a verified staging deployment is promoted to production this way.`,
      );
    const now = await stagingCheck(trx, s.id, true);
    if (now.problem || !now.checkId)
      throw new DomainError(
        'staging_evidence_stale',
        `This staging deployment is not verified evidence: ${now.problem ?? 'no deciding check.'}`,
      );
    const gated = await gatedEnvironments(trx, s.company_id);
    const open = await trx
      .selectFrom('deployments')
      .select('id')
      .where('staging_deployment_id', '=', s.id)
      .where('environment', '=', 'production')
      .where('status', '=', 'requested')
      .orderBy('created_at', 'desc')
      .executeTakeFirst();
    if (open) {
      const d = await lockDeployment(trx, open.id);
      if (!d) throw notFound();
      if (d.staging_check_id === now.checkId) return { status: 200, body: toDeployment(d, gated) };
      const row = await trx
        .updateTable('deployments')
        .set({ staging_check_id: now.checkId })
        .where('id', '=', d.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(
        trx,
        ctx,
        'deployment.staging_evidence_rebound',
        'deployment',
        d.id,
        {
          applicationId: d.application_id,
          stagingDeploymentId: s.id,
          fromCheckId: d.staging_check_id,
          toCheckId: now.checkId,
        },
        'DeploymentStagingEvidenceRebound',
        row.version,
      );
      return { status: 200, body: toDeployment(row, gated) };
    }
    let row: DeploymentRow;
    try {
      row = await trx
        .insertInto('deployments')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: s.company_id,
          application_id: s.application_id,
          environment: 'production',
          repository_id: s.repository_id,
          build_id: s.build_id,
          artifact_id: s.artifact_id,
          revision: s.revision,
          artifact_digest: s.artifact_digest,
          approval_request_id: null,
          provider: null,
          external_id: null,
          external_url: null,
          environment_url: null,
          log_url: null,
          status_detail: null,
          rolls_back_deployment_id: null,
          restores_deployment_id: null,
          staging_deployment_id: s.id,
          staging_check_id: now.checkId,
          requested_by: ctx.scope.userId,
          promoted_by: null,
          started_at: null,
          finished_at: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    } catch (e) {
      if (isCheckViolation(e))
        throw new DomainError(
          'conflict',
          'The staging deployment’s artifact can no longer be deployed (its build is not a succeeded build of this application).',
        );
      throw e;
    }
    await this.audit(
      trx,
      ctx,
      'deployment.requested',
      'deployment',
      row.id,
      {
        applicationId: row.application_id,
        environment: row.environment,
        revision: row.revision,
        artifactDigest: row.artifact_digest,
        rollsBackDeploymentId: null,
        restoresDeploymentId: null,
        stagingDeploymentId: s.id,
        stagingCheckId: now.checkId,
      },
      'DeploymentRequested',
    );
    return { status: 201, body: toDeployment(row, gated) };
  }

  /** The trace's staging-evidence block (null outside staging and production). */
  async view(trx: Trx, d: DeploymentRow): Promise<In<typeof StagingEvidence>> {
    if (d.environment === 'staging') {
      const [now, prod] = await Promise.all([
        stagingCheck(trx, d.id, false),
        trx
          .selectFrom('deployments')
          .select(['id', 'status', 'staging_check_id', 'created_at'])
          .where('staging_deployment_id', '=', d.id)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(20)
          .execute(),
      ]);
      return {
        kind: 'staging',
        eligible: !now.problem && !!now.checkId,
        reason:
          now.problem ??
          'Verified in staging: the deciding post-release check verified this exact artifact.',
        checkId: now.checkId,
        productionDeployments: prod.map((p) => ({
          deploymentId: p.id,
          status: p.status,
          checkId: p.staging_check_id as string,
          createdAt: p.created_at.toISOString(),
        })),
      };
    }
    if (d.environment !== 'production') return null;
    const need =
      !d.rolls_back_deployment_id && (await requiresVerifiedStaging(trx, d.application_id));
    if (!d.staging_deployment_id || !d.staging_check_id)
      return {
        kind: 'production',
        required: need,
        stagingDeploymentId: null,
        checkId: null,
        holds: null,
        reason: d.rolls_back_deployment_id
          ? 'A rollback restores an earlier production deployment exactly; staging evidence does not apply.'
          : need && d.status === 'requested'
            ? required('production')
            : 'Not promoted from a verified staging deployment.',
        invalidation: null,
      };
    const now = await stagingCheck(trx, d.staging_deployment_id, false);
    const holds = !now.problem && now.checkId === d.staging_check_id;
    const inv = holds ? null : await stagingInvalidation(trx, d);
    return {
      kind: 'production',
      required: need,
      stagingDeploymentId: d.staging_deployment_id,
      checkId: d.staging_check_id,
      holds,
      reason: now.problem
        ? `The staging evidence no longer holds: ${now.problem}`
        : holds
          ? 'The staging deployment of this exact artifact is verified by the check it was bound to.'
          : 'The deciding staging check changed after this deployment was bound to it; promote the staging deployment again to bind the new check.',
      invalidation: inv
        ? {
            key: inv.key,
            cause: inv.cause,
            reason: inv.reason,
            since: inv.since.toISOString(),
            decidingCheckId: inv.decidingCheckId,
            addressedByCheckId: await addressedBy(trx, d.id, inv.key),
          }
        : null,
    };
  }

  private async application(trx: Trx, id: string) {
    const a = await trx
      .selectFrom('applications')
      .select(['id', 'company_id'])
      .where('id', '=', id)
      .executeTakeFirst();
    if (!a) throw notFound();
    return a;
  }

  async policy(
    scope: TenantScope,
    applicationId: string,
  ): Promise<In<typeof ApplicationReleasePolicy>> {
    return withTenantTx(this.db, scope, async (trx) => {
      await this.application(trx, applicationId);
      return this.policyIn(trx, applicationId);
    });
  }

  private async policyIn(
    trx: Trx,
    applicationId: string,
  ): Promise<In<typeof ApplicationReleasePolicy>> {
    const p = await trx
      .selectFrom('application_release_policies')
      .selectAll()
      .where('application_id', '=', applicationId)
      .executeTakeFirst();
    return {
      applicationId,
      requireVerifiedStaging: p?.require_verified_staging ?? false,
      version: p?.version ?? 0,
      updatedBy: p?.updated_by ?? null,
      updatedAt: p ? p.updated_at.toISOString() : null,
    };
  }

  /** Owners and admins set the policy; If-Match names the stored version ("0" while none). */
  async putPolicy(
    ctx: ReleaseCtx & { role: Role },
    applicationId: string,
    expected: number,
    requireVerifiedStaging: boolean,
  ): Promise<In<typeof ApplicationReleasePolicy>> {
    if (!roleMeets(ctx.role, 'admin'))
      throw new DomainError('forbidden', 'Only an owner or admin can change the release policy.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const app = await this.application(trx, applicationId);
      const cur = await trx
        .selectFrom('application_release_policies')
        .selectAll()
        .where('application_id', '=', applicationId)
        .forUpdate()
        .executeTakeFirst();
      if ((cur?.version ?? 0) !== expected)
        throw new DomainError(
          'precondition_failed',
          'If-Match does not match the current version.',
        );
      if (cur)
        await trx
          .updateTable('application_release_policies')
          .set({
            require_verified_staging: requireVerifiedStaging,
            updated_by: ctx.scope.userId,
            updated_at: new Date(),
          })
          .where('application_id', '=', applicationId)
          .execute();
      else
        await trx
          .insertInto('application_release_policies')
          .values({
            tenant_id: ctx.scope.tenantId,
            company_id: app.company_id,
            application_id: app.id,
            require_verified_staging: requireVerifiedStaging,
            updated_by: ctx.scope.userId,
          })
          .execute()
          .catch((e: unknown) => {
            if ((e as { code?: string }).code === '23505')
              throw new DomainError(
                'precondition_failed',
                'The release policy was just created; reload it.',
              );
            throw e;
          });
      const out = await this.policyIn(trx, applicationId);
      await this.audit(
        trx,
        ctx,
        'application.release_policy_set',
        'application',
        applicationId,
        { requireVerifiedStaging, previous: cur?.require_verified_staging ?? false },
        'ApplicationReleasePolicySet',
        out.version,
      );
      return out;
    });
  }
}
