import { sql, type Kysely } from 'kysely';

/**
 * Builds, built artifacts and deployments; production promotion gated by approval; the
 * deployed-revision trace (PRD LIF-009, OPS-003, KNW-004). ADR-0038.
 *
 * - builds: one CI or reported build of an application's repository at an exact revision.
 *   `github_actions` builds are read from GitHub Actions workflow runs (external id = run id) and
 *   move forward only (queued → in_progress → terminal); `api`/`manual` builds are recorded
 *   finished. Terminal statuses are final.
 * - artifacts_built: immutable outputs (name, sha256 digest, kind, uri) of a succeeded build.
 * - deployments: application, environment, revision and artifact digest, bound to a recorded
 *   artifact of a succeeded build of that application at that revision. The state machine
 *   requested → approved → in_progress → succeeded | failed, succeeded → rolled_back is enforced
 *   here. Leaving `requested` with an approval request requires that request to be an approved
 *   `deployment.promote` whose target names exactly this deployment, revision, digest and
 *   environment; production never leaves `requested` without one. `rolled_back` is reached only
 *   when a later deployment that rolls this one back has succeeded.
 * - pull_requests.merge_commit_sha: the commit a merge produced (trace: revision → pull request).
 * - approval_policies.gated_environments: deployment.promote only; environments whose promotion
 *   needs approval (always production).
 * - asset_relations: application produces artifact, artifact built_from repository, artifact
 *   deployed_as deployment; artifacts include built artifacts, deployments are records now.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ pull request merge commit
ALTER TABLE pull_requests ADD COLUMN merge_commit_sha text CHECK (merge_commit_sha ~ '^[0-9a-f]{40}$');
CREATE INDEX pull_requests_head_sha_idx ON pull_requests (tenant_id, head_sha);
CREATE INDEX pull_requests_merge_commit_idx ON pull_requests (tenant_id, merge_commit_sha)
  WHERE merge_commit_sha IS NOT NULL;
GRANT UPDATE (merge_commit_sha) ON pull_requests TO app_runtime;

-- ------------------------------------------------------------------ gated environments
ALTER TABLE approval_policies ADD COLUMN gated_environments text[]
  CONSTRAINT approval_policies_gated_environments CHECK (
    gated_environments IS NULL
    OR (action = 'deployment.promote'
        AND cardinality(gated_environments) BETWEEN 1 AND 3
        AND 'production' = ANY (gated_environments)
        AND gated_environments <@ ARRAY['development','staging','production']::text[]));
GRANT UPDATE (gated_environments) ON approval_policies TO app_runtime;

-- ------------------------------------------------------------------ builds
CREATE TABLE builds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}$'),
  source text NOT NULL CHECK (source IN ('github_actions','manual','api')),
  external_id text CHECK (length(external_id) BETWEEN 1 AND 200),
  name text CHECK (length(name) BETWEEN 1 AND 200),
  status text NOT NULL CHECK (status IN ('queued','in_progress','succeeded','failed','cancelled')),
  conclusion text CHECK (length(conclusion) BETWEEN 1 AND 50),
  url text CHECK (length(url) <= 500 AND url ~ '^https?://[^[:space:]]+$'),
  started_at timestamptz,
  finished_at timestamptz,
  recorded_by uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  CHECK (source <> 'github_actions' OR external_id IS NOT NULL),
  -- Reported builds are recorded once they finished; only CI runs are observed while running.
  CHECK (source = 'github_actions' OR status IN ('succeeded','failed','cancelled')),
  CHECK ((status IN ('succeeded','failed','cancelled')) = (finished_at IS NOT NULL)),
  CHECK (finished_at IS NULL OR started_at IS NULL OR finished_at >= started_at)
);
CREATE UNIQUE INDEX builds_external_idx ON builds (tenant_id, repository_id, source, external_id)
  WHERE external_id IS NOT NULL;
CREATE INDEX builds_application_idx ON builds (tenant_id, application_id, created_at DESC);
CREATE INDEX builds_revision_idx ON builds (tenant_id, application_id, revision);

CREATE FUNCTION build_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_order constant text[] := ARRAY['queued','in_progress','succeeded'];
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- The repository belongs to the build's application.
    IF NOT EXISTS (SELECT 1 FROM repositories r WHERE r.id = NEW.repository_id
                   AND r.tenant_id = NEW.tenant_id AND r.application_id = NEW.application_id) THEN
      RAISE EXCEPTION 'repository % is not a repository of application %', NEW.repository_id, NEW.application_id
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.application_id, NEW.repository_id, NEW.revision,
      NEW.source, NEW.external_id, NEW.recorded_by, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.application_id, OLD.repository_id,
      OLD.revision, OLD.source, OLD.external_id, OLD.recorded_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a build keeps its application, repository, revision and source' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('succeeded','failed','cancelled') THEN
    IF (NEW.status, NEW.conclusion, NEW.url, NEW.name, NEW.started_at, NEW.finished_at)
       IS DISTINCT FROM (OLD.status, OLD.conclusion, OLD.url, OLD.name, OLD.started_at, OLD.finished_at) THEN
      RAISE EXCEPTION 'a finished build cannot change' USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := OLD.version;
    NEW.updated_at := OLD.updated_at;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status AND NEW.status IN ('queued','in_progress')
     AND array_position(v_order, NEW.status) < array_position(v_order, OLD.status) THEN
    RAISE EXCEPTION 'illegal build transition % > %', OLD.status, NEW.status USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER builds_guard BEFORE INSERT OR UPDATE ON builds FOR EACH ROW EXECUTE FUNCTION build_guard();
CREATE TRIGGER builds_no_delete BEFORE DELETE ON builds FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ built artifacts
CREATE TABLE artifacts_built (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  build_id uuid NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200 AND name ~ '^[A-Za-z0-9][A-Za-z0-9._/@:+-]*$'),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  kind text NOT NULL CHECK (kind IN ('container','package','bundle')),
  uri text CHECK (length(uri) BETWEEN 1 AND 500 AND uri !~ '[[:space:][:cntrl:]]'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, build_id, name),
  FOREIGN KEY (tenant_id, company_id, build_id) REFERENCES builds (tenant_id, company_id, id)
);
CREATE INDEX artifacts_built_digest_idx ON artifacts_built (tenant_id, digest);

CREATE FUNCTION artifact_built_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM builds b WHERE b.id = NEW.build_id AND b.tenant_id = NEW.tenant_id
                 AND b.status = 'succeeded') THEN
    RAISE EXCEPTION 'only a succeeded build has artifacts' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER artifacts_built_guard BEFORE INSERT ON artifacts_built
  FOR EACH ROW EXECUTE FUNCTION artifact_built_guard();
CREATE TRIGGER artifacts_built_immutable BEFORE UPDATE OR DELETE ON artifacts_built
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ deployments
CREATE TABLE deployments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('development','staging','production')),
  repository_id uuid NOT NULL,
  build_id uuid NOT NULL,
  artifact_id uuid NOT NULL,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}$'),
  artifact_digest text NOT NULL CHECK (artifact_digest ~ '^sha256:[0-9a-f]{64}$'),
  status text NOT NULL DEFAULT 'requested'
    CHECK (status IN ('requested','approved','in_progress','succeeded','failed','rolled_back')),
  approval_request_id uuid,
  provider text CHECK (provider IN ('github','none')),
  external_id text CHECK (length(external_id) BETWEEN 1 AND 100),
  external_url text CHECK (length(external_url) <= 500 AND external_url ~ '^https?://[^[:space:]]+$'),
  environment_url text CHECK (length(environment_url) <= 500 AND environment_url ~ '^https?://[^[:space:]]+$'),
  log_url text CHECK (length(log_url) <= 500 AND log_url ~ '^https?://[^[:space:]]+$'),
  status_detail text CHECK (length(status_detail) BETWEEN 1 AND 2000),
  rolls_back_deployment_id uuid,
  requested_by uuid NOT NULL,
  promoted_by uuid,
  started_at timestamptz,
  finished_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, build_id) REFERENCES builds (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, artifact_id) REFERENCES artifacts_built (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, approval_request_id) REFERENCES approval_requests (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, rolls_back_deployment_id) REFERENCES deployments (tenant_id, company_id, id),
  CHECK (rolls_back_deployment_id IS DISTINCT FROM id),
  -- Promotion names who promoted it, where it was recorded and when it started.
  CHECK ((status = 'requested') = (promoted_by IS NULL)),
  CHECK ((status = 'requested') = (provider IS NULL)),
  CHECK ((status = 'requested') = (started_at IS NULL)),
  CHECK ((status IN ('succeeded','failed','rolled_back')) = (finished_at IS NOT NULL)),
  CHECK (provider IS DISTINCT FROM 'none' OR external_id IS NULL),
  -- Production never leaves requested without an approval request (OPS-003).
  CHECK (environment <> 'production' OR status = 'requested' OR approval_request_id IS NOT NULL),
  CHECK (status <> 'requested' OR approval_request_id IS NULL)
);
CREATE INDEX deployments_application_idx ON deployments (tenant_id, application_id, environment, created_at DESC);
CREATE INDEX deployments_revision_idx ON deployments (tenant_id, revision);
-- One promotion in flight per application and environment.
CREATE UNIQUE INDEX deployments_one_active_idx ON deployments (tenant_id, application_id, environment)
  WHERE status IN ('approved','in_progress');

-- The artifact is a recorded output of a succeeded build of this application at this revision.
CREATE FUNCTION deployment_artifact_check(d deployments) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM artifacts_built a JOIN builds b ON b.id = a.build_id AND b.tenant_id = a.tenant_id
     WHERE a.id = d.artifact_id AND a.tenant_id = d.tenant_id AND b.id = d.build_id
       AND b.application_id = d.application_id AND b.repository_id = d.repository_id
       AND b.revision = d.revision AND a.digest = d.artifact_digest AND b.status = 'succeeded') THEN
    RAISE EXCEPTION 'the artifact % is not an output of a succeeded build of this application at %',
      d.artifact_digest, d.revision USING ERRCODE = 'check_violation';
  END IF;
END $$;
REVOKE ALL ON FUNCTION deployment_artifact_check(deployments) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION deployment_artifact_check(deployments) TO app_runtime;

CREATE FUNCTION deployment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
         OR v_prior.environment <> NEW.environment OR v_prior.revision = NEW.revision THEN
        RAISE EXCEPTION 'a rollback names a succeeded deployment of another revision in the same environment'
          USING ERRCODE = 'check_violation';
      END IF;
      -- Only what is live now can be rolled back: the latest succeeded deployment there.
      IF EXISTS (SELECT 1 FROM deployments l WHERE l.tenant_id = NEW.tenant_id
                   AND l.application_id = NEW.application_id AND l.environment = NEW.environment
                   AND l.status = 'succeeded' AND l.id <> v_prior.id AND l.finished_at > v_prior.finished_at) THEN
        RAISE EXCEPTION 'a rollback names the deployment that is live in that environment'
          USING ERRCODE = 'check_violation';
      END IF;
      -- ... back to a revision that was deployed there successfully before it.
      IF NOT EXISTS (SELECT 1 FROM deployments e WHERE e.tenant_id = NEW.tenant_id
                       AND e.application_id = NEW.application_id AND e.environment = NEW.environment
                       AND e.revision = NEW.revision AND e.status IN ('succeeded','rolled_back')
                       AND e.finished_at <= v_prior.finished_at) THEN
        RAISE EXCEPTION 'a rollback returns to a revision deployed successfully there before'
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
         OR v_target->>'artifactDigest' IS DISTINCT FROM NEW.artifact_digest THEN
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
CREATE TRIGGER deployments_guard BEFORE INSERT OR UPDATE ON deployments
  FOR EACH ROW EXECUTE FUNCTION deployment_guard();
CREATE TRIGGER deployments_no_delete BEFORE DELETE ON deployments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS
ALTER TABLE builds ENABLE ROW LEVEL SECURITY;
ALTER TABLE builds FORCE ROW LEVEL SECURITY;
ALTER TABLE artifacts_built ENABLE ROW LEVEL SECURITY;
ALTER TABLE artifacts_built FORCE ROW LEVEL SECURITY;
ALTER TABLE deployments ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployments FORCE ROW LEVEL SECURITY;
CREATE POLICY builds_read ON builds FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY builds_insert ON builds FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND recorded_by = auth.current_user_id());
CREATE POLICY builds_update ON builds FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifacts_built_read ON artifacts_built FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY artifacts_built_insert ON artifacts_built FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY deployments_read ON deployments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY deployments_insert ON deployments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id());
-- Promotion names the person in context; later updates keep the promoter.
CREATE POLICY deployments_update ON deployments FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (status <> 'approved' OR promoted_by = auth.current_user_id()));

REVOKE ALL ON builds, artifacts_built, deployments FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (status, conclusion, url, name, started_at, finished_at) ON builds TO app_runtime;
GRANT SELECT, INSERT ON artifacts_built TO app_runtime;
GRANT SELECT, INSERT, UPDATE (revision, artifact_digest, build_id, artifact_id, repository_id, status,
  approval_request_id, provider, external_id, external_url, environment_url, log_url, status_detail,
  promoted_by, started_at, finished_at) ON deployments TO app_runtime;

-- ------------------------------------------------------------------ asset relations
-- Built artifacts are artifacts; deployments are records now (ADR-0032 decision 2). The body is
-- not validated here: planning it as the owner would meet FORCE RLS; it runs as the runtime role.
SET LOCAL check_function_bodies = off;
CREATE OR REPLACE FUNCTION asset_exists(p_tenant uuid, p_company uuid, p_type text, p_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT CASE p_type
    WHEN 'product' THEN EXISTS (SELECT 1 FROM products x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'application' THEN EXISTS (SELECT 1 FROM applications x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'repository' THEN EXISTS (SELECT 1 FROM repositories x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'artifact' THEN EXISTS (SELECT 1 FROM artifacts x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
                      OR EXISTS (SELECT 1 FROM artifacts_built x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'deployment' THEN EXISTS (SELECT 1 FROM deployments x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'interface' THEN EXISTS (SELECT 1 FROM interfaces x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    WHEN 'data_asset' THEN EXISTS (SELECT 1 FROM data_assets x WHERE x.id = p_id AND x.tenant_id = p_tenant AND x.company_id = p_company)
    ELSE false
  END
$$;
SET LOCAL check_function_bodies = on;

ALTER TABLE asset_relations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE asset_relations DROP CONSTRAINT asset_relation_shape;
ALTER TABLE asset_relations ADD CONSTRAINT asset_relation_shape CHECK (
  (relation = 'contains' AND ((from_type = 'product' AND to_type = 'application')
                              OR (from_type = 'application' AND to_type = 'repository')))
  OR (relation IN ('produces','consumes') AND from_type = 'application' AND to_type IN ('interface','data_asset'))
  OR (relation = 'produces' AND from_type = 'application' AND to_type = 'artifact')
  OR (relation = 'built_from' AND from_type = 'artifact' AND to_type = 'repository')
  OR (relation = 'deployed_as' AND from_type = 'artifact' AND to_type = 'deployment')
  OR (relation = 'derives_from' AND from_type IN ('data_asset','interface','artifact')
                                AND to_type IN ('data_asset','interface','artifact')));
ALTER TABLE asset_relations FORCE ROW LEVEL SECURITY;
`.execute(db);
}
