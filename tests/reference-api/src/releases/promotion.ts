import { sql, type Selectable, type Transaction } from 'kysely';
import type { z } from 'zod';
import type { Deployment } from '@aicos/contracts';
import {
  DEFAULT_GATED_ENVIRONMENTS,
  DomainError,
  type DeploymentEnvironment,
  type ErrorCode,
} from '@aicos/domain';
import { ProviderError, redact } from '@aicos/integrations';
import type { DB as Schema, DeploymentsTable, TenantScope } from '@aicos/database';
import { recordChange } from '../audit/record.js';
import { github, type GitHubClientFactory } from '../engineering/engineering.service.js';
import type { SecretStore } from '../secrets/secret-store.js';

type Trx = Transaction<Schema>;
type In<T extends z.ZodType> = z.infer<T>;
export type DeploymentRow = Selectable<DeploymentsTable>;

export interface ReleaseCtx {
  scope: TenantScope;
  correlationId: string;
  /**
   * Set when a deployed application acts with its own build token (ADR-0038 decision 4): the
   * scope is then the tenant's service principal, and audits name the application and credential.
   */
  service?: { applicationId: string; credentialId: string; clientId: string };
  /**
   * `service` when the tenant's service principal acts on its own (ADR-0089: the deployment
   * status reconciler finishing a GitHub deployment); audits then name the actor as `service`.
   */
  actorType?: 'human' | 'service';
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Environments whose promotion needs an approved `deployment.promote` (OPS-003; ADR-0038). */
export async function gatedEnvironments(
  trx: Trx,
  companyId: string,
): Promise<readonly DeploymentEnvironment[]> {
  const row = await trx
    .selectFrom('approval_policies')
    .select('gated_environments')
    .where('company_id', '=', companyId)
    .where('action', '=', 'deployment.promote')
    .executeTakeFirst();
  return row?.gated_environments ?? DEFAULT_GATED_ENVIRONMENTS;
}

export function toDeployment(d: DeploymentRow, gated: readonly string[]): In<typeof Deployment> {
  return {
    id: d.id,
    companyId: d.company_id,
    applicationId: d.application_id,
    environment: d.environment,
    repositoryId: d.repository_id,
    buildId: d.build_id,
    artifactId: d.artifact_id,
    revision: d.revision,
    artifactDigest: d.artifact_digest,
    status: d.status,
    requiresApproval: gated.includes(d.environment),
    approvalRequestId: d.approval_request_id,
    provider: d.provider,
    externalId: d.external_id,
    externalUrl: d.external_url,
    environmentUrl: d.environment_url,
    logUrl: d.log_url,
    statusDetail: d.status_detail,
    rollsBackDeploymentId: d.rolls_back_deployment_id,
    restoresDeploymentId: d.restores_deployment_id,
    stagingDeploymentId: d.staging_deployment_id,
    stagingCheckId: d.staging_check_id,
    requestedBy: d.requested_by,
    promotedBy: d.promoted_by,
    startedAt: iso(d.started_at),
    finishedAt: iso(d.finished_at),
    version: d.version,
    createdAt: d.created_at.toISOString(),
    updatedAt: d.updated_at.toISOString(),
  };
}

/**
 * Names where a deployment outcome comes from, for the database guard (transaction-local):
 * `github` (read from GitHub), `refused` (GitHub refused at promotion), `abandon` (a person
 * ended a stuck promotion). A GitHub deployment's outcome is refused from any other path.
 */
export async function setOutcomeSource(
  trx: Trx,
  source: '' | 'github' | 'refused' | 'abandon',
): Promise<void> {
  await sql`SELECT set_config('app.deployment_outcome', ${source}, true)`.execute(trx);
}

/** Locks a deployment for one state change; a concurrent change answers 409, not a wait. */
export async function lockDeployment(trx: Trx, id: string): Promise<DeploymentRow | undefined> {
  return trx
    .selectFrom('deployments')
    .selectAll()
    .where('id', '=', id)
    .forUpdate()
    .noWait()
    .executeTakeFirst()
    .catch((e: unknown) => {
      if ((e as { code?: string }).code === '55P03')
        throw new DomainError(
          'conflict',
          'Another change to this deployment is in progress. Try again shortly.',
        );
      throw e;
    });
}

/**
 * A `failed` outcome either ended the deployment `failed` (a provider refusal) or refused before
 * promoting anything (a moot rollback, which stays `requested`).
 */
export type PromotionOutcome =
  | { kind: 'in_progress'; deployment: DeploymentRow }
  | { kind: 'failed'; deployment: DeploymentRow; error: string; code?: ErrorCode };

/**
 * The live deployment of an application in an environment (ADR-0084): the latest `succeeded`
 * one by finish time, as the release overview and the database guard (migration 0071) read it;
 * undefined when nothing has gone live there.
 */
export async function liveDeployment(
  trx: Trx,
  applicationId: string,
  environment: DeploymentEnvironment,
): Promise<{ id: string; revision: string; finished_at: Date | null } | undefined> {
  return trx
    .selectFrom('deployments')
    .select(['id', 'revision', 'finished_at'])
    .where('application_id', '=', applicationId)
    .where('environment', '=', environment)
    .where('status', '=', 'succeeded')
    .orderBy(sql`finished_at DESC NULLS LAST`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
}

/** What a promotion approval binds as the release it replaces (null: a first launch). */
export async function replacedRelease(
  trx: Trx,
  applicationId: string,
  environment: DeploymentEnvironment,
): Promise<{ deploymentId: string; revision: string } | null> {
  const live = await liveDeployment(trx, applicationId, environment);
  return live ? { deploymentId: live.id, revision: live.revision } : null;
}

/**
 * Why an approval bound to `replaces` (absent: requested before the binding) no longer describes
 * the release transition, or null (ADR-0084). A production approval without the binding needs a
 * fresh review; elsewhere it keeps the earlier rule.
 */
export async function replacedReleaseStale(
  trx: Trx,
  t: {
    applicationId: string;
    environment: DeploymentEnvironment;
    revision: string;
    replaces?: { deploymentId: string; revision: string } | null | undefined;
  },
): Promise<string | null> {
  if (t.replaces === undefined)
    return t.environment === 'production'
      ? `This approval was requested before production approvals named the release they replace, so it needs a fresh review. Request a new approval for ${t.revision.slice(0, 12)}.`
      : null;
  const live = await liveDeployment(trx, t.applicationId, t.environment);
  if ((live?.id ?? null) === (t.replaces?.deploymentId ?? null)) return null;
  const was = t.replaces ? t.replaces.revision.slice(0, 12) : 'nothing (a first launch)';
  const now = live
    ? `${live.revision.slice(0, 12)} (deployment ${live.id.slice(0, 8)})`
    : 'nothing';
  return `This approval reviewed ${was} → ${t.revision.slice(0, 12)} in ${t.environment}, but ${now} is live there now. Request a new approval to review ${live ? live.revision.slice(0, 12) : 'nothing'} → ${t.revision.slice(0, 12)}; nothing was changed.`;
}

/**
 * Takes the release lane of an application and environment for this transaction (ADR-0084):
 * every live-state change there takes the same lock (migration 0071), so a promotion reads what
 * is live with no completion in between. A lane held by another change answers 409, not a wait.
 */
export async function lockReleaseLane(
  trx: Trx,
  applicationId: string,
  environment: DeploymentEnvironment,
): Promise<void> {
  const r = await sql<{
    ok: boolean;
  }>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`deployment-live:${applicationId}:${environment}`}, 0)) AS ok`.execute(
    trx,
  );
  if (!r.rows[0]?.ok)
    throw new DomainError(
      'conflict',
      `Another release change of this application in ${environment} is being recorded. Try again shortly.`,
    );
}

/**
 * Why a rollback can no longer be promoted, or null: the deployment it rolls back is no longer
 * `succeeded`, or another deployment went live after it in the same environment. The database
 * refuses the same promotion (migration 0062).
 */
export async function rollbackMoot(trx: Trx, d: DeploymentRow): Promise<string | null> {
  if (!d.rolls_back_deployment_id) return null;
  const prior = await trx
    .selectFrom('deployments')
    .select(['id', 'status', 'finished_at'])
    .where('id', '=', d.rolls_back_deployment_id)
    .executeTakeFirst();
  if (!prior || prior.status !== 'succeeded' || !prior.finished_at)
    return `The deployment this rollback was meant to replace is ${prior?.status ?? 'gone'}, so the rollback no longer applies. Request a new one from what is live now.`;
  const later = await trx
    .selectFrom('deployments')
    .select(['id', 'revision'])
    .where('application_id', '=', d.application_id)
    .where('environment', '=', d.environment)
    .where('status', '=', 'succeeded')
    .where('id', '<>', prior.id)
    .where('finished_at', '>', prior.finished_at)
    .orderBy('finished_at', 'desc')
    .executeTakeFirst();
  return later
    ? `A newer release (${later.revision.slice(0, 12)}) went live in ${d.environment} after this rollback was requested, so it no longer applies. Request a new one from what is live now.`
    : null;
}

/**
 * Promotes a requested deployment (locked by the caller): requested → approved → in_progress,
 * recorded as a GitHub Deployment of exactly the revision, or, for a local git repository,
 * recorded in the platform only (`provider: none`, no external effect). A permanent provider
 * refusal ends the deployment `failed`; a transient one or a missing connection throws, so the
 * caller's transaction rolls back and nothing changes. The caller has already checked the
 * approval (if the environment is gated) and passes its id.
 */
export async function promoteDeployment(
  trx: Trx,
  ctx: ReleaseCtx,
  client: GitHubClientFactory,
  secrets: SecretStore,
  d: DeploymentRow,
  approvalRequestId: string | null,
  /**
   * The approval's binding of the release it replaces (ADR-0084), re-checked under the release
   * lane before anything is written; omitted for a promotion that needs no approval.
   */
  bound?: { replaces?: { deploymentId: string; revision: string } | null | undefined },
): Promise<PromotionOutcome> {
  if (d.status !== 'requested')
    throw new DomainError(
      'conflict',
      `This deployment is ${d.status}; only a requested deployment can be promoted.`,
    );
  // A rollback is promoted only while what it rolls back is still live there (ADR-0076): a newer
  // release that went live after it was requested (or approved) makes it moot. Nothing changes;
  // on the approval path the request is closed as failed.
  // A rollback requested before it named the deployment it restores (ADR-0078) is promoted only
  // once someone has chosen that deployment; nothing changes until then, and an approval stays.
  if (d.rolls_back_deployment_id && !d.restores_deployment_id)
    throw new DomainError(
      'conflict',
      'This rollback does not name the earlier deployment it restores. Choose it (PATCH the deployment with restoresDeploymentId) before promoting.',
    );
  // ADR-0084: hold the lane, then re-check what the approval reviewed; nothing has been written.
  await lockReleaseLane(trx, d.application_id, d.environment);
  const moot = d.rolls_back_deployment_id ? await rollbackMoot(trx, d) : null;
  if (moot) return { kind: 'failed', deployment: d, error: moot };
  if (bound) {
    const stale = await replacedReleaseStale(trx, {
      applicationId: d.application_id,
      environment: d.environment,
      revision: d.revision,
      ...bound,
    });
    if (stale)
      return { kind: 'failed', deployment: d, error: stale, code: 'release_predecessor_stale' };
  }
  const active = await trx
    .selectFrom('deployments')
    .select('id')
    .where('application_id', '=', d.application_id)
    .where('environment', '=', d.environment)
    .where('status', 'in', ['approved', 'in_progress'])
    .executeTakeFirst();
  if (active)
    throw new DomainError(
      'conflict',
      `Another deployment of this application to ${d.environment} is in progress (${active.id}). Report its outcome first.`,
    );
  const repo = await trx
    .selectFrom('repositories as r')
    .leftJoin('connections as c', 'c.id', 'r.connection_id')
    .select([
      'r.provider',
      'r.owner_name',
      'r.repo_name',
      'c.credential_ref',
      'c.status as connection_status',
      'c.provider as connection_provider',
    ])
    .where('r.id', '=', d.repository_id)
    .executeTakeFirstOrThrow();
  // Configuration problems change nothing: fix the connection and promote again.
  let gh: Awaited<ReturnType<typeof github>> | null = null;
  if (repo.provider === 'github') {
    if (
      !repo.credential_ref ||
      repo.connection_status !== 'active' ||
      repo.connection_provider !== 'github'
    )
      throw new DomainError(
        'integration_not_connected',
        'The repository has no active GitHub connection, so the deployment cannot be recorded on GitHub.',
      );
    gh = await github(
      secrets,
      repo.credential_ref,
      { tenantId: ctx.scope.tenantId, companyId: d.company_id, at: trx },
      client,
    );
  }
  const me = ctx.scope.userId;
  await trx
    .updateTable('deployments')
    .set({
      status: 'approved',
      approval_request_id: approvalRequestId,
      promoted_by: me,
      provider: gh ? 'github' : 'none',
      started_at: new Date(),
    })
    .where('id', '=', d.id)
    .execute();
  // KNW-004: the artifact is now fixed; record that it was deployed as this deployment.
  await trx
    .insertInto('asset_relations')
    .values({
      tenant_id: ctx.scope.tenantId,
      company_id: d.company_id,
      from_type: 'artifact',
      from_id: d.artifact_id,
      relation: 'deployed_as',
      to_type: 'deployment',
      to_id: d.id,
      origin: 'catalog',
      created_by: me,
    })
    .execute();

  let outcome: PromotionOutcome;
  if (!gh) {
    const row = await trx
      .updateTable('deployments')
      .set({
        status: 'in_progress',
        status_detail:
          'Recorded in the platform only: the repository is a local git repository, so no external deployment record was created. Report the outcome when the deployment finishes.',
      })
      .where('id', '=', d.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    outcome = { kind: 'in_progress', deployment: row };
  } else {
    try {
      // Idempotent on retry (ADR-0078): an earlier attempt whose response was lost may already
      // have created the GitHub deployment for this record (matched by its payload). Only a
      // complete listing without it permits a create; a partial or failed read says nothing, so
      // the deployment stays requested and is retried later, and a conflicting record needs a
      // person to reconcile it.
      let lookup;
      try {
        lookup = await gh.gh.findPlatformDeployment(repo.owner_name, repo.repo_name, {
          sha: d.revision,
          environment: d.environment,
          platformId: d.id,
          artifactDigest: d.artifact_digest,
        });
      } catch (e) {
        if (!(e instanceof ProviderError)) throw e;
        throw new DomainError(
          'not_ready',
          'GitHub could not list existing deployments right now. Try again shortly.',
        );
      }
      if (lookup.outcome === 'inconclusive')
        throw new DomainError(
          'not_ready',
          redact(
            `GitHub could not list existing deployments completely (${lookup.reason}), so a new one is not created. Try again shortly.`,
            [gh.token],
          ).slice(0, 500),
        );
      // ADR-0084: one match read before the listing broke off is a candidate, not a verified
      // match: it is neither adopted nor followed, and nothing is created. A retry reads again.
      if (lookup.outcome === 'candidate')
        throw new DomainError(
          'not_ready',
          redact(
            `GitHub deployment ${lookup.candidateId} matches this deployment, but the listing could not be read completely (${lookup.reason}), so another record may also match. Nothing was attached or created; try again shortly.`,
            [gh.token],
          ).slice(0, 500),
        );
      if (lookup.outcome === 'conflict')
        throw new DomainError(
          'conflict',
          redact(
            `${lookup.reason}. Reconcile the GitHub deployments of ${d.revision.slice(0, 12)} in ${d.environment} (delete or correct the conflicting record), then promote again; nothing was created.`,
            [gh.token],
          ).slice(0, 500),
        );
      const existing = lookup.outcome === 'found' ? lookup.deployment : null;
      const created =
        existing ??
        (await gh.gh.createDeployment(repo.owner_name, repo.repo_name, {
          sha: d.revision,
          environment: d.environment,
          description: `AI Company OS deployment ${d.id.slice(0, 8)} of ${d.artifact_digest.slice(0, 19)}`,
          payload: { aicosDeploymentId: d.id, artifactDigest: d.artifact_digest },
          productionEnvironment: d.environment === 'production',
        }));
      const row = await trx
        .updateTable('deployments')
        .set({
          status: 'in_progress',
          external_id: created.id,
          external_url: /^https?:\/\//.test(created.url) ? created.url.slice(0, 500) : null,
          status_detail: `GitHub deployment ${created.id} ${existing ? 'found (created by an earlier attempt)' : 'created'} for ${created.sha.slice(0, 12)}; awaiting a status from the deploying pipeline.`,
        })
        .where('id', '=', d.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      outcome = { kind: 'in_progress', deployment: row };
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      if (e.transient)
        throw new DomainError('not_ready', 'GitHub is unavailable right now. Try again shortly.');
      const error = redact(`GitHub refused the deployment: ${e.message}`, [gh.token]).slice(
        0,
        2000,
      );
      await trx
        .updateTable('deployments')
        .set({ status: 'in_progress' })
        .where('id', '=', d.id)
        .execute();
      await setOutcomeSource(trx, 'refused');
      const row = await trx
        .updateTable('deployments')
        .set({ status: 'failed', finished_at: new Date(), status_detail: error })
        .where('id', '=', d.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await setOutcomeSource(trx, '');
      outcome = { kind: 'failed', deployment: row, error };
    }
  }
  const r = outcome.deployment;
  await recordChange(trx, {
    tenantId: ctx.scope.tenantId,
    actorId: me,
    correlationId: ctx.correlationId,
    action: outcome.kind === 'failed' ? 'deployment.failed' : 'deployment.promoted',
    resourceType: 'deployment',
    resourceId: r.id,
    metadata: {
      applicationId: r.application_id,
      environment: r.environment,
      revision: r.revision,
      artifactDigest: r.artifact_digest,
      provider: r.provider,
      externalId: r.external_id,
      approvalRequestId,
      status: r.status,
      ...(outcome.kind === 'failed' ? { error: outcome.error } : {}),
    },
    event: {
      type: outcome.kind === 'failed' ? 'DeploymentFailed' : 'DeploymentPromoted',
      version: r.version,
      payload: {
        id: r.id,
        applicationId: r.application_id,
        environment: r.environment,
        revision: r.revision,
        status: r.status,
      },
    },
  });
  return outcome;
}
