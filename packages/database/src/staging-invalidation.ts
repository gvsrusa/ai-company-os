import { sql, type Transaction } from 'kysely';
import type { DB } from './schema.js';

/**
 * Staging-evidence decisions shared by the API (promotion, trace, work queue, push sender) and
 * the worker's push planner (ADR-0089, ADR-0096), so a push episode names exactly the
 * invalidation the work queue shows. Everything reads in the caller's transaction, under the
 * caller's row policies.
 */
type Trx = Transaction<DB>;
/** The deployment fields an invalidation is decided from. */
export interface StagingBoundDeployment {
  environment: string;
  status: string;
  staging_deployment_id: string | null;
  staging_check_id: string | null;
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
  d: StagingBoundDeployment,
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

/**
 * The push episode of a live production deployment's current unaddressed staging invalidation
 * (ADR-0096): `staging:<deployment id>:<invalidation key>`, or null while the evidence holds or a
 * production check addresses the current invalidation. A later invalidation is a new key and so
 * a new episode; the same one replayed is the same episode.
 */
export async function stagingInvalidationEpisode(
  trx: Trx,
  d: StagingBoundDeployment & { id: string },
): Promise<string | null> {
  const inv = await stagingInvalidation(trx, d);
  if (!inv || (await addressedBy(trx, d.id, inv.key))) return null;
  return `staging:${d.id}:${inv.key}`;
}

/**
 * The readiness episode of a consumer migration (ADR-0086, ADR-0096): open, on a deprecated
 * version, whose migration task was accepted or cancelled. The task's transition into that
 * state names the episode (`migration:<migration id>:<transition id>`), so the same readiness
 * replayed is one episode. Null when the migration is not ready (closed, task still open).
 */
export async function migrationReadiness(
  trx: Trx,
  migrationId: string,
): Promise<{ episode: string; companyId: string; taskId: string } | null> {
  const m = await trx
    .selectFrom('consumer_migrations as m')
    .innerJoin('tasks as t', 't.id', 'm.migration_task_id')
    .innerJoin('interface_versions as v', 'v.id', 'm.interface_version_id')
    .select(['m.id', 'm.company_id', 'm.status', 't.id as task_id', 't.state', 'v.lifecycle'])
    .where('m.id', '=', migrationId)
    .executeTakeFirst();
  if (
    !m ||
    (m.status !== 'pending' && m.status !== 'in_progress') ||
    m.lifecycle !== 'deprecated' ||
    (m.state !== 'accepted' && m.state !== 'cancelled')
  )
    return null;
  const x = await trx
    .selectFrom('task_transitions')
    .select('id')
    .where('task_id', '=', m.task_id)
    .where('to_state', '=', m.state)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return {
    episode: `migration:${m.id}:${x ? x.id : m.state}`,
    companyId: m.company_id,
    taskId: m.task_id,
  };
}
