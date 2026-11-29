import { sql, type Kysely } from 'kysely';

/**
 * Release provenance from staging, and GitHub Actions rerun attempts (ADR-0085, amends ADR-0038,
 * ADR-0064, ADR-0068).
 *
 * Staging evidence for production:
 * - deployments.staging_deployment_id / staging_check_id: a forward production deployment
 *   created from a verified staging deployment names that deployment and the post-release check
 *   that decided it was verified. Composite FKs (the check is a check of that deployment, same
 *   tenant and company). Both or neither; only for a forward (non-rollback) production
 *   deployment. The binding changes only while the deployment is requested, and the deployment
 *   always carries exactly the staging deployment's repository, build, artifact, revision and
 *   digest.
 * - application_release_policies: per application, an opt-in `require_verified_staging`. With it
 *   on, a forward production deployment is promoted only with staging evidence. Versioned
 *   (If-Match); owners and admins write it as themselves; any active member reads it. No row:
 *   off (version 0). Recovery rollbacks keep their exact historical-production target (ADR-0078).
 * - staging_verified_check(staging, lock): the one decision of whether a staging deployment is
 *   verified evidence now — it succeeded, its deciding check (the uncorrected check with the
 *   latest observation, ADR-0064) is `verified` and does not rely on a withdrawn link
 *   (ADR-0068). Returns that check or the problem.
 * - Serialization: recording a check, withdrawing a link and evaluating staging evidence take one
 *   transaction-scoped advisory lock per verified deployment (deployment_verification_lock),
 *   always before the per-link lock of ADR-0068, so whichever commits first decides and the
 *   other sees it (READ COMMITTED: a new snapshot per statement after the lock). The promotion
 *   guard (requested → approved) re-evaluates under that lock before anything is sent to a
 *   provider, and refuses when the evidence no longer holds, the deciding check changed, or the
 *   approval names other evidence (target.stagingEvidence).
 *
 * GitHub Actions attempts:
 * - builds.run_attempt: the workflow run attempt a `github_actions` build records. Imported runs
 *   are keyed by repository, run id and attempt, so a rerun is a new build and the first attempt
 *   stays as history. Existing rows keep NULL (attempt unknown) and stay as recorded until
 *   provider evidence identifies the attempt; the attempt, once set, never changes. Rows with an
 *   unknown attempt keep the old uniqueness per run id.
 * - build_run_lock(repository, run): serializes concurrent syncs of one run.
 * - build_syncs: one immutable row per sync — which revisions were inspected (from the recent
 *   tracked pull requests), and per revision whether the read was complete, partial or
 *   unavailable, so "no runs" is only said after a complete empty read.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ build attempts
ALTER TABLE builds ADD COLUMN run_attempt integer;
ALTER TABLE builds ADD CONSTRAINT builds_run_attempt_ci
  CHECK (run_attempt IS NULL OR (source = 'github_actions' AND run_attempt BETWEEN 1 AND 1000000));
DROP INDEX builds_external_idx;
CREATE UNIQUE INDEX builds_external_idx ON builds (tenant_id, repository_id, source, external_id)
  WHERE external_id IS NOT NULL AND run_attempt IS NULL;
CREATE UNIQUE INDEX builds_run_attempt_idx ON builds (tenant_id, repository_id, external_id, run_attempt)
  WHERE run_attempt IS NOT NULL;

CREATE FUNCTION build_attempt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.run_attempt IS NOT NULL AND NEW.run_attempt IS DISTINCT FROM OLD.run_attempt THEN
    RAISE EXCEPTION 'a build keeps its run attempt' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER builds_attempt_guard BEFORE UPDATE ON builds
  FOR EACH ROW EXECUTE FUNCTION build_attempt_guard();

CREATE FUNCTION build_run_lock(repo uuid, run text) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('build_run:' || repo::text || ':' || run, 0));
$$;

CREATE TABLE build_syncs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  result text NOT NULL CHECK (result IN ('runs_found','none','incomplete')),
  revisions jsonb NOT NULL
    CHECK (jsonb_typeof(revisions) = 'array' AND octet_length(revisions::text) <= 65536),
  recorded integer NOT NULL CHECK (recorded >= 0),
  updated integer NOT NULL CHECK (updated >= 0),
  synced_by uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, synced_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX build_syncs_repository_idx ON build_syncs (tenant_id, repository_id, created_at DESC);
CREATE INDEX build_syncs_application_idx ON build_syncs (tenant_id, application_id, created_at DESC);
CREATE TRIGGER build_syncs_immutable BEFORE UPDATE OR DELETE ON build_syncs
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE build_syncs ENABLE ROW LEVEL SECURITY;
ALTER TABLE build_syncs FORCE ROW LEVEL SECURITY;
CREATE POLICY build_syncs_read ON build_syncs FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY build_syncs_insert ON build_syncs FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND synced_by = auth.current_user_id());
REVOKE ALL ON build_syncs FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON build_syncs TO app_runtime;
GRANT UPDATE (run_attempt) ON builds TO app_runtime;
REVOKE ALL ON FUNCTION build_run_lock(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION build_run_lock(uuid, text) TO app_runtime;

-- ------------------------------------------------------------------ release policy
CREATE TABLE application_release_policies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  require_verified_staging boolean NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, application_id),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER application_release_policies_versioned BEFORE UPDATE ON application_release_policies
  FOR EACH ROW EXECUTE FUNCTION bump_version();
ALTER TABLE application_release_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE application_release_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY application_release_policies_read ON application_release_policies FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY application_release_policies_insert ON application_release_policies FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY application_release_policies_update ON application_release_policies FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
REVOKE ALL ON application_release_policies FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE ON application_release_policies TO app_runtime;

-- ------------------------------------------------------------------ verification serialization
CREATE FUNCTION deployment_verification_lock(dep uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('deployment_verification:' || dep::text, 0));
$$;
CREATE FUNCTION deployment_verification_check_lock() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM deployment_verification_lock(NEW.deployment_id);
  RETURN NEW;
END $$;
-- Named to run before deployment_verifications_guard (triggers fire in name order).
CREATE TRIGGER deployment_verifications_0_lock BEFORE INSERT ON deployment_verifications
  FOR EACH ROW EXECUTE FUNCTION deployment_verification_check_lock();
-- A withdrawal takes the deployment's lock first, then the link's (ADR-0068), in the same order
-- as a check that cites evidence (check insert, then evidence rows).
CREATE OR REPLACE FUNCTION deployment_verification_link_withdrawal_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM deployment_verification_lock(NEW.deployment_id);
  PERFORM deployment_verification_link_lock(NEW.link_id);
  RETURN NEW;
END $$;

CREATE FUNCTION staging_verified_check(p_staging uuid, p_lock boolean)
RETURNS TABLE (check_id uuid, problem text) LANGUAGE plpgsql AS $$
DECLARE
  s record;
  v record;
BEGIN
  IF p_lock THEN
    PERFORM deployment_verification_lock(p_staging);
  END IF;
  SELECT d.id, d.environment, d.status INTO s FROM deployments d WHERE d.id = p_staging;
  IF s.id IS NULL THEN
    RETURN QUERY SELECT NULL::uuid, 'The staging deployment is not visible.'::text;
    RETURN;
  END IF;
  IF s.environment <> 'staging' THEN
    RETURN QUERY SELECT NULL::uuid, 'Only a verified staging deployment is promoted to production this way.'::text;
    RETURN;
  END IF;
  IF s.status <> 'succeeded' THEN
    RETURN QUERY SELECT NULL::uuid,
      format('The staging deployment is %s, so it is not live evidence.', replace(s.status, '_', ' '));
    RETURN;
  END IF;
  SELECT c.id, c.outcome INTO v FROM deployment_verifications c
   WHERE c.deployment_id = p_staging
     AND NOT EXISTS (SELECT 1 FROM deployment_verifications x
                      WHERE x.tenant_id = c.tenant_id AND x.corrects_id = c.id)
   ORDER BY c.observed_at DESC, c.created_at DESC, c.id DESC
   LIMIT 1;
  IF v.id IS NULL THEN
    RETURN QUERY SELECT NULL::uuid, 'No post-release check of the staging deployment is recorded.'::text;
    RETURN;
  END IF;
  IF EXISTS (
      SELECT 1 FROM deployment_verification_evidence ev
        JOIN evidence_records r ON r.tenant_id = ev.tenant_id AND r.id = ev.evidence_id
             AND r.subject_type = 'change_record'
        JOIN deployment_verification_links l ON l.tenant_id = ev.tenant_id
             AND l.deployment_id = p_staging AND l.change_record_id = r.subject_id
        JOIN deployment_verification_link_withdrawals w ON w.tenant_id = l.tenant_id AND w.link_id = l.id
       WHERE ev.verification_id = v.id) THEN
    RETURN QUERY SELECT v.id,
      'The deciding staging check relied on a withdrawn link, so it no longer decides.'::text;
    RETURN;
  END IF;
  IF v.outcome <> 'verified' THEN
    RETURN QUERY SELECT v.id, 'The deciding staging check failed.'::text;
    RETURN;
  END IF;
  RETURN QUERY SELECT v.id, NULL::text;
END $$;
REVOKE ALL ON FUNCTION deployment_verification_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_verification_lock(uuid) TO app_runtime;
REVOKE ALL ON FUNCTION staging_verified_check(uuid, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION staging_verified_check(uuid, boolean) TO app_runtime;

-- ------------------------------------------------------------------ staging evidence binding
ALTER TABLE deployments ADD COLUMN staging_deployment_id uuid, ADD COLUMN staging_check_id uuid;
-- Validating the new FKs reads every tenant's rows as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0065).
ALTER TABLE deployments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE deployment_verifications NO FORCE ROW LEVEL SECURITY;
ALTER TABLE deployments
  ADD CONSTRAINT deployments_staging_fk FOREIGN KEY (tenant_id, company_id, staging_deployment_id)
    REFERENCES deployments (tenant_id, company_id, id),
  ADD CONSTRAINT deployments_staging_check_fk
    FOREIGN KEY (tenant_id, company_id, staging_deployment_id, staging_check_id)
    REFERENCES deployment_verifications (tenant_id, company_id, deployment_id, id),
  ADD CONSTRAINT deployments_staging_pair
    CHECK ((staging_deployment_id IS NULL) = (staging_check_id IS NULL)),
  ADD CONSTRAINT deployments_staging_forward_production
    CHECK (staging_deployment_id IS NULL
           OR (environment = 'production' AND rolls_back_deployment_id IS NULL
               AND staging_deployment_id <> id));
ALTER TABLE deployment_verifications FORCE ROW LEVEL SECURITY;
ALTER TABLE deployments FORCE ROW LEVEL SECURITY;
CREATE INDEX deployments_staging_idx ON deployments (tenant_id, staging_deployment_id)
  WHERE staging_deployment_id IS NOT NULL;

CREATE FUNCTION deployment_staging_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_staging record;
  v_eval record;
  v_target jsonb;
  v_bound_changed boolean := false;
  v_artifact_changed boolean := false;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    v_bound_changed := (NEW.staging_deployment_id, NEW.staging_check_id)
      IS DISTINCT FROM (OLD.staging_deployment_id, OLD.staging_check_id);
    v_artifact_changed :=
      (NEW.revision, NEW.artifact_digest, NEW.build_id, NEW.artifact_id, NEW.repository_id)
      IS DISTINCT FROM (OLD.revision, OLD.artifact_digest, OLD.build_id, OLD.artifact_id, OLD.repository_id);
    IF v_bound_changed AND NOT (OLD.status = 'requested' AND NEW.status = 'requested') THEN
      RAISE EXCEPTION 'the staging evidence of a deployment is chosen only while it is requested'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.staging_deployment_id IS NOT NULL AND (TG_OP = 'INSERT' OR v_bound_changed OR v_artifact_changed) THEN
    SELECT * INTO v_staging FROM deployments e
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.staging_deployment_id;
    IF v_staging.id IS NULL OR v_staging.environment <> 'staging'
       OR v_staging.application_id <> NEW.application_id
       OR (v_staging.repository_id, v_staging.build_id, v_staging.artifact_id, v_staging.revision,
           v_staging.artifact_digest)
          IS DISTINCT FROM (NEW.repository_id, NEW.build_id, NEW.artifact_id, NEW.revision,
           NEW.artifact_digest) THEN
      RAISE EXCEPTION 'a production deployment from staging carries exactly the artifact its staging deployment ran'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'requested' AND NEW.status = 'approved'
     AND NEW.environment = 'production' AND NEW.rolls_back_deployment_id IS NULL THEN
    IF NEW.approval_request_id IS NOT NULL THEN
      SELECT r.target INTO v_target FROM approval_requests r
       WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.approval_request_id;
      IF (v_target->'stagingEvidence'->>'deploymentId') IS DISTINCT FROM NEW.staging_deployment_id::text
         OR (v_target->'stagingEvidence'->>'checkId') IS DISTINCT FROM NEW.staging_check_id::text THEN
        RAISE EXCEPTION 'the approval does not cover this deployment''s staging evidence'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    IF NEW.staging_deployment_id IS NOT NULL THEN
      SELECT * INTO v_eval FROM staging_verified_check(NEW.staging_deployment_id, true);
      IF v_eval.problem IS NOT NULL THEN
        RAISE EXCEPTION 'staging evidence no longer holds: %', v_eval.problem
          USING ERRCODE = 'check_violation';
      END IF;
      IF v_eval.check_id IS DISTINCT FROM NEW.staging_check_id THEN
        RAISE EXCEPTION 'the deciding staging check changed after this deployment was bound to it'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF EXISTS (SELECT 1 FROM application_release_policies p
                   WHERE p.tenant_id = NEW.tenant_id AND p.application_id = NEW.application_id
                     AND p.require_verified_staging) THEN
      RAISE EXCEPTION 'this application promotes to production only an artifact verified in staging'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployments_staging_guard BEFORE INSERT OR UPDATE ON deployments
  FOR EACH ROW EXECUTE FUNCTION deployment_staging_guard();

GRANT UPDATE (staging_deployment_id, staging_check_id) ON deployments TO app_runtime;
`.execute(db);
}
