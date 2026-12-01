import { Inject, Injectable } from '@nestjs/common';
import type { Kysely, Transaction } from 'kysely';
import type { z } from 'zod';
import type {
  DeploymentCheckRemediationCreate,
  DeploymentCheckRollbackCreate,
  DeploymentVerification,
} from '@aicos/contracts';
import { can } from '@aicos/authz';
import { DomainError, type Role } from '@aicos/domain';
import {
  isCheckViolation,
  isUniqueViolation,
  withTenantTx,
  type DB as Schema,
} from '@aicos/database';
import { DB } from '../tokens.js';
import { recordChange } from '../audit/record.js';
import type { ActorCtx } from '../common/actor-tx.js';
import { lockDeployment, type DeploymentRow } from './promotion.js';
import { ReleasesService } from './releases.service.js';
import { DeploymentVerificationService } from './verification.service.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export interface RecoveryCtx extends ActorCtx {
  role: Role;
}

const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const invalid = (detail: string, path: string) =>
  new DomainError('validation_failed', detail, { errors: [{ path, message: detail }] });

/**
 * Recovery from a failed post-release check (ADR-0076): the person the work queue routes it to
 * (or anyone else who may record checks) links a remediation task, or requests a rollback to an
 * earlier successful release at its exact revision and artifact. Each action is an immutable
 * response row on the check; a rollback is an ordinary requested deployment, so promoting it
 * still takes its own explicit deployment.promote approval in a gated environment. Only the
 * deciding failed check of a live deployment is answered. Runs under tenant RLS: another
 * tenant's deployment is 404.
 */
@Injectable()
export class DeploymentRecoveryService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(DeploymentVerificationService)
    private readonly verification: DeploymentVerificationService,
    @Inject(ReleasesService) private readonly releases: ReleasesService,
  ) {}

  /** The deployment and its deciding failed check; 404/409 otherwise. */
  private async decidingFailed(trx: Trx, d: DeploymentRow, checkId: string) {
    const checks = await trx
      .selectFrom('deployment_verifications')
      .selectAll()
      .where('deployment_id', '=', d.id)
      .execute();
    const check = checks.find((c) => c.id === checkId);
    if (!check) throw notFound();
    if (d.status !== 'succeeded')
      throw new DomainError(
        'conflict',
        `This deployment is ${d.status}; only a live deployment's failed check is recovered.`,
      );
    const s = (await this.verification.summaries(trx, [d])).get(d.id);
    if (!s || s.status !== 'failed' || s.checkId !== check.id)
      throw new DomainError(
        'conflict',
        check.outcome === 'failed'
          ? 'This check no longer decides the deployment (a later or correcting check does); answer the deciding one.'
          : 'Only a failed post-release check is answered with a remediation task or a rollback.',
      );
    return check;
  }

  private audit(
    trx: Trx,
    ctx: ActorCtx,
    d: DeploymentRow,
    action: string,
    metadata: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'deployment',
      resourceId: d.id,
      metadata: { applicationId: d.application_id, environment: d.environment, ...metadata },
      event: {
        type: 'DeploymentCheckResponded',
        version: d.version,
        payload: { id: d.id, ...metadata },
      },
    });
  }

  private insertError(e: unknown, path: string): never {
    if (isUniqueViolation(e))
      throw new DomainError('conflict', 'That recovery action is already recorded on this check.');
    if (isCheckViolation(e)) {
      const m = String((e as Error).message);
      if (/open rollback already/.test(m))
        throw new DomainError('conflict', 'A rollback from this check is already requested.');
      if (/open task/.test(m)) throw new DomainError('conflict', 'The task is cancelled.');
      throw invalid('The recovery action does not fit this check.', path);
    }
    throw e;
  }

  remediate(
    ctx: RecoveryCtx,
    deploymentId: string,
    checkId: string,
    input: In<typeof DeploymentCheckRemediationCreate>,
  ): Promise<In<typeof DeploymentVerification>> {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await trx
        .selectFrom('deployments')
        .selectAll()
        .where('id', '=', deploymentId)
        .executeTakeFirst();
      if (!d) throw notFound();
      const check = await this.decidingFailed(trx, d, checkId);
      const task = await trx
        .selectFrom('tasks')
        .select(['id', 'company_id', 'state', 'title'])
        .where('id', '=', input.taskId)
        .executeTakeFirst();
      if (!task || task.company_id !== d.company_id)
        throw invalid('taskId is not a task of this company.', 'taskId');
      if (task.state === 'cancelled')
        throw new DomainError('conflict', 'The task is cancelled; link an open task.');
      const row = await trx
        .insertInto('deployment_check_responses')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          deployment_id: d.id,
          verification_id: check.id,
          kind: 'remediation_task',
          task_id: task.id,
          rollback_deployment_id: null,
          note: input.note ?? null,
          responded_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => this.insertError(e, 'taskId'));
      await this.audit(trx, ctx, d, 'deployment.check_remediation_linked', {
        responseId: row.id,
        checkId: check.id,
        kind: 'remediation_task',
        taskId: task.id,
      });
      return this.verification.view(trx, d);
    });
  }

  /**
   * Requests a rollback of the live deployment whose deciding check failed, to an earlier
   * successful release of it (exact revision and artifact). The deployment is locked so two
   * people answering at once get one rollback (the other a 409). Nothing is promoted here.
   */
  rollback(
    ctx: RecoveryCtx,
    deploymentId: string,
    checkId: string,
    input: In<typeof DeploymentCheckRollbackCreate>,
  ): Promise<In<typeof DeploymentVerification>> {
    if (!can(ctx.role, 'catalog.write'))
      throw new DomainError('forbidden', 'Requesting a deployment needs catalog.write.');
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const d = await lockDeployment(trx, deploymentId);
      if (!d) throw notFound();
      const check = await this.decidingFailed(trx, d, checkId);
      const target = (await this.verification.rollbackTargets(trx, d)).find(
        (t) => t.deploymentId === input.targetDeploymentId,
      );
      if (!target)
        throw invalid(
          'targetDeploymentId is not an earlier release of this application that went live in this environment with another revision or artifact.',
          'targetDeploymentId',
        );
      const open = await trx
        .selectFrom('deployment_check_responses as r')
        .innerJoin('deployments as b', 'b.id', 'r.rollback_deployment_id')
        .select('b.id')
        .where('r.verification_id', '=', check.id)
        .where('b.status', 'in', ['requested', 'approved', 'in_progress', 'succeeded'])
        .executeTakeFirst();
      if (open)
        throw new DomainError(
          'conflict',
          `A rollback from this check is already requested (${open.id}).`,
        );
      // The ordinary rollback rules apply (only the live deployment, back to an artifact that went
      // live there before); the database re-checks them.
      const created = await this.releases.requestDeployment(trx, ctx, d.application_id, {
        environment: d.environment,
        revision: target.revision,
        artifactDigest: target.artifactDigest,
        rollsBackDeploymentId: d.id,
        // Pinned to exactly the deployment chosen, not any build of that revision (ADR-0078).
        restoresDeploymentId: target.deploymentId,
      });
      const row = await trx
        .insertInto('deployment_check_responses')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: d.company_id,
          deployment_id: d.id,
          verification_id: check.id,
          kind: 'rollback',
          task_id: null,
          rollback_deployment_id: created.id,
          note: input.note ?? null,
          responded_by: ctx.scope.userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
        .catch((e: unknown) => this.insertError(e, 'targetDeploymentId'));
      await this.audit(trx, ctx, d, 'deployment.check_rollback_requested', {
        responseId: row.id,
        checkId: check.id,
        kind: 'rollback',
        rollbackDeploymentId: created.id,
        targetDeploymentId: target.deploymentId,
        revision: target.revision,
        artifactDigest: target.artifactDigest,
      });
      return this.verification.view(trx, d);
    });
  }
}
