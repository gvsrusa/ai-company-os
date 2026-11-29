import { sql, type Kysely } from 'kysely';

/**
 * Exact build artifacts in rollbacks and promotion approvals (ADR-0087, amends ADR-0038,
 * ADR-0076 and ADR-0078).
 *
 * - A rollback may restore an earlier deployment at the same revision as the live one when its
 *   artifact digest differs (two builds of one commit can produce different artifacts). It is
 *   refused only when revision and digest are both the live deployment's: restoring the identical
 *   artifact is a no-op. The artifact it returns to (revision and digest) must have gone live in
 *   that environment no later than the deployment it replaces; deployment_restore_guard (0065)
 *   still pins the exact deployment, build, artifact and repository.
 * - A deployment.promote approval whose target names the build artifact (artifactId, buildId,
 *   repositoryId) covers only exactly that artifact record: re-pointing a requested deployment at
 *   another build of identical revision and digest makes the approval no longer apply. Targets
 *   recorded before this migration name none of them and keep the revision-and-digest binding.
 *
 * Only deployment_guard() is replaced; no rows change, so it applies to existing data as is.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE OR REPLACE FUNCTION deployment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pair text;
  v_target jsonb;
  v_prior deployments%ROWTYPE;
  v_source text := coalesce(current_setting('app.deployment_outcome', true), '');
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'a deployment starts requested' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM deployment_artifact_check(NEW);
    IF NEW.rolls_back_deployment_id IS NOT NULL THEN
      SELECT * INTO v_prior FROM deployments p
       WHERE p.id = NEW.rolls_back_deployment_id AND p.tenant_id = NEW.tenant_id;
      IF NOT FOUND OR v_prior.status <> 'succeeded' OR v_prior.application_id <> NEW.application_id
         OR v_prior.environment <> NEW.environment
         OR (v_prior.revision = NEW.revision AND v_prior.artifact_digest = NEW.artifact_digest) THEN
        RAISE EXCEPTION 'a rollback names a succeeded deployment of another artifact in the same environment'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Only what is live now can be rolled back: the latest succeeded deployment there.
      IF EXISTS (SELECT 1 FROM deployments l WHERE l.tenant_id = NEW.tenant_id
                   AND l.application_id = NEW.application_id AND l.environment = NEW.environment
                   AND l.status = 'succeeded' AND l.id <> v_prior.id AND l.finished_at > v_prior.finished_at) THEN
        RAISE EXCEPTION 'a rollback names the deployment that is live in that environment'
          USING ERRCODE = 'check_violation';
      END IF;
      -- ... back to an artifact (revision and digest) that went live there before it.
      IF NOT EXISTS (SELECT 1 FROM deployments e WHERE e.tenant_id = NEW.tenant_id
                       AND e.application_id = NEW.application_id AND e.environment = NEW.environment
                       AND e.revision = NEW.revision AND e.artifact_digest = NEW.artifact_digest
                       AND e.status IN ('succeeded','rolled_back')
                       AND e.finished_at <= v_prior.finished_at) THEN
        RAISE EXCEPTION 'a rollback returns to an artifact deployed successfully there before'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.application_id, NEW.environment, NEW.requested_by,
      NEW.rolls_back_deployment_id, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.application_id, OLD.environment,
      OLD.requested_by, OLD.rolls_back_deployment_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a deployment keeps its application, environment and requester' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.revision, NEW.artifact_digest, NEW.build_id, NEW.artifact_id, NEW.repository_id)
     IS DISTINCT FROM (OLD.revision, OLD.artifact_digest, OLD.build_id, OLD.artifact_id, OLD.repository_id) THEN
    IF OLD.status <> 'requested' OR NEW.status <> 'requested' THEN
      RAISE EXCEPTION 'only a requested deployment can change its artifact' USING ERRCODE = 'check_violation';
    END IF;
    PERFORM deployment_artifact_check(NEW);
  END IF;
  IF NEW.approval_request_id IS DISTINCT FROM OLD.approval_request_id
     AND NOT (OLD.status = 'requested' AND NEW.status = 'approved') THEN
    RAISE EXCEPTION 'the approval is bound when a deployment is promoted' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.promoted_by, NEW.provider, NEW.started_at) IS DISTINCT FROM (OLD.promoted_by, OLD.provider, OLD.started_at)
     AND NOT (OLD.status = 'requested' AND NEW.status = 'approved') THEN
    RAISE EXCEPTION 'promotion details are set once, when a deployment is promoted' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status <> OLD.status THEN
    pair := OLD.status || '>' || NEW.status;
    IF pair NOT IN ('requested>approved','approved>in_progress','in_progress>succeeded',
                    'in_progress>failed','approved>failed','succeeded>rolled_back') THEN
      RAISE EXCEPTION 'illegal deployment transition %', pair USING ERRCODE = 'check_violation';
    END IF;
    -- approved is transient: it fails only when a person abandons a stuck promotion.
    IF pair = 'approved>failed' AND v_source <> 'abandon' THEN
      RAISE EXCEPTION 'an approved deployment fails only when abandoned' USING ERRCODE = 'check_violation';
    END IF;
    -- A GitHub deployment's outcome is GitHub's: success only as read from GitHub; failure as
    -- read from GitHub, as a provider refusal at promotion, or when abandoned.
    IF OLD.provider = 'github' AND pair = 'in_progress>succeeded' AND v_source <> 'github' THEN
      RAISE EXCEPTION 'a GitHub deployment succeeds only as GitHub reports it' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.provider = 'github' AND pair = 'in_progress>failed' AND v_source NOT IN ('github','refused','abandon') THEN
      RAISE EXCEPTION 'a GitHub deployment fails only as GitHub reports it, or when abandoned' USING ERRCODE = 'check_violation';
    END IF;
    -- Separation of duties: whoever asked for a production promotion does not declare it live.
    IF pair = 'in_progress>succeeded' AND OLD.provider = 'none' AND NEW.environment = 'production'
       AND EXISTS (SELECT 1 FROM approval_requests r WHERE r.id = OLD.approval_request_id
                     AND r.tenant_id = OLD.tenant_id AND r.requested_by_type = 'human'
                     AND r.requested_by_id = auth.current_user_id()) THEN
      RAISE EXCEPTION 'the person who asked for this promotion cannot report it succeeded'
        USING ERRCODE = 'check_violation';
    END IF;
    -- Environments the company's policy gates need the approval (production always does).
    IF pair = 'requested>approved' AND NEW.approval_request_id IS NULL
       AND NEW.environment = ANY (coalesce(
         (SELECT p.gated_environments FROM approval_policies p WHERE p.tenant_id = NEW.tenant_id
             AND p.company_id = NEW.company_id AND p.action = 'deployment.promote'),
         ARRAY['production']::text[])) THEN
      RAISE EXCEPTION 'promotion to % needs an approved deployment.promote request', NEW.environment
        USING ERRCODE = 'check_violation';
    END IF;
    IF pair = 'requested>approved' AND NEW.approval_request_id IS NOT NULL THEN
      SELECT r.target INTO v_target FROM approval_requests r
       WHERE r.id = NEW.approval_request_id AND r.tenant_id = NEW.tenant_id
         AND r.action = 'deployment.promote' AND r.status = 'approved';
      IF v_target IS NULL
         OR v_target->>'deploymentId' IS DISTINCT FROM NEW.id::text
         OR v_target->>'applicationId' IS DISTINCT FROM NEW.application_id::text
         OR v_target->>'environment' IS DISTINCT FROM NEW.environment
         OR v_target->>'revision' IS DISTINCT FROM NEW.revision
         OR v_target->>'artifactDigest' IS DISTINCT FROM NEW.artifact_digest
         -- 0074: an approval that names the exact build artifact covers only that one.
         OR (v_target ? 'artifactId' AND v_target->>'artifactId' IS DISTINCT FROM NEW.artifact_id::text)
         OR (v_target ? 'buildId' AND v_target->>'buildId' IS DISTINCT FROM NEW.build_id::text)
         OR (v_target ? 'repositoryId'
             AND v_target->>'repositoryId' IS DISTINCT FROM NEW.repository_id::text) THEN
        RAISE EXCEPTION 'the approval does not cover this deployment, revision and artifact'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF pair = 'succeeded>rolled_back' AND NOT EXISTS (
        SELECT 1 FROM deployments n WHERE n.tenant_id = NEW.tenant_id
           AND n.rolls_back_deployment_id = NEW.id AND n.status = 'succeeded') THEN
      RAISE EXCEPTION 'a deployment is rolled back only by a succeeded rollback deployment'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF OLD.status NOT IN ('requested','in_progress') THEN
    -- Approved is transient; finished deployments do not change (except rolled_back above).
    RAISE EXCEPTION 'a % deployment cannot change', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
`.execute(db);
}
