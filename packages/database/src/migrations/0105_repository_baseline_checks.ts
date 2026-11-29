import { sql, type Kysely } from 'kysely';

/**
 * ADR-0118: a baseline check of a repository's test profile before the first coding run.
 *
 * - `repository_baseline_checks`: one explicit, person-requested run of the repository's test
 *   profile against an unmodified commit, on the execution environment of the selected AI
 *   employee (the platform worker, or that employee's private pool). Its inputs are bound when it
 *   is requested and never change: repository (and its owner/name as recorded), commit SHA and
 *   branch, the test profile (snapshotted by the database from `repository_test_profiles`, as for
 *   agent runs; a value supplied by the inserting role is replaced), the runner image, and the
 *   platform or pool. The task and employee that were selected are recorded for context only.
 *   A check is not an agent run: it has no model route, no spend, no pull request, no task
 *   transition and no evidence record, and the worker sees nothing of those through it.
 * - Members read; owners, admins and members request (as themselves). Only the API may fail a
 *   check that was never dispatched or whose deadline passed; the worker bound to the check
 *   (`app.run_id` = the check's id, from its signed envelope) runs it and records the report and
 *   the log. Terminal states are final; rows are never deleted.
 * - One open (queued or running) check per repository and execution environment.
 * - Private pools: a pool job may now belong to a baseline check instead of a run
 *   (`pool_jobs.baseline_check_id`, kind `baseline_tests`; exactly one of the two). The check's
 *   worker creates and follows only its own check's job, for the check's own pool and company;
 *   the job's deadline is the check's.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE repository_baseline_checks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  owner_name text NOT NULL CHECK (length(owner_name) BETWEEN 1 AND 100),
  repo_name text NOT NULL CHECK (length(repo_name) BETWEEN 1 AND 100),
  default_branch text NOT NULL CHECK (length(default_branch) BETWEEN 1 AND 255),
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
  test_profile jsonb NOT NULL
    CHECK (jsonb_typeof(test_profile) = 'object' AND octet_length(test_profile::text) <= 1000),
  runner_image text NOT NULL CHECK (runner_image ~ '^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$'),
  execution text NOT NULL CHECK (execution IN ('platform','pool')),
  worker_pool_id uuid,
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','completed','failed')),
  report jsonb CHECK (report IS NULL OR (jsonb_typeof(report) = 'object' AND octet_length(report::text) <= 4000)),
  log text CHECK (log IS NULL OR octet_length(log) <= 1048576),
  log_sha256 text CHECK (log_sha256 ~ '^sha256:[0-9a-f]{64}$'),
  failure_reason text CHECK (length(failure_reason) BETWEEN 1 AND 1000),
  requested_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deadline_at timestamptz NOT NULL,
  started_at timestamptz,
  finished_at timestamptz,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES connections (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, worker_pool_id) REFERENCES worker_pools (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id),
  CHECK ((execution = 'pool') = (worker_pool_id IS NOT NULL)),
  CHECK ((status = 'completed') = (report IS NOT NULL AND log IS NOT NULL AND log_sha256 IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((status IN ('completed','failed')) = (finished_at IS NOT NULL)),
  CHECK (status = 'queued' OR status = 'failed' OR started_at IS NOT NULL)
);
CREATE UNIQUE INDEX repository_baseline_checks_one_open
  ON repository_baseline_checks (tenant_id, repository_id, coalesce(worker_pool_id, '00000000-0000-0000-0000-000000000000'::uuid))
  WHERE status IN ('queued','running');
CREATE INDEX repository_baseline_checks_latest
  ON repository_baseline_checks (tenant_id, repository_id, created_at DESC, id DESC);

-- The profile is the database's, from the repository at insert time; the deadline follows it.
CREATE FUNCTION repository_baseline_checks_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT jsonb_build_object('repositoryId', p.repository_id, 'runner', p.runner,
                            'version', p.version, 'timeoutSeconds', p.timeout_seconds)
    INTO NEW.test_profile
    FROM repository_test_profiles p
   WHERE p.tenant_id = NEW.tenant_id AND p.repository_id = NEW.repository_id;
  IF NEW.test_profile IS NULL THEN
    NEW.test_profile := jsonb_build_object('repositoryId', NEW.repository_id, 'runner', 'node_test',
                                           'version', 0, 'timeoutSeconds', 120);
  END IF;
  NEW.status := 'queued';
  NEW.report := NULL;
  NEW.log := NULL;
  NEW.log_sha256 := NULL;
  NEW.failure_reason := NULL;
  NEW.started_at := NULL;
  NEW.finished_at := NULL;
  NEW.created_at := now();
  -- Download, pickup by a pool and the suite itself: the suite's timeout plus ten minutes.
  NEW.deadline_at := now() + make_interval(secs => (NEW.test_profile->>'timeoutSeconds')::int + 600);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION repository_baseline_checks_snapshot() FROM PUBLIC;
CREATE TRIGGER repository_baseline_checks_snapshot BEFORE INSERT ON repository_baseline_checks
  FOR EACH ROW EXECUTE FUNCTION repository_baseline_checks_snapshot();

-- Inputs never change; queued → running → completed|failed, queued → failed; terminal is final.
-- The API (app_runtime) may only fail a check that is still queued or whose deadline passed.
CREATE FUNCTION repository_baseline_checks_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.task_id, NEW.agent_id,
      NEW.repository_id, NEW.connection_id, NEW.owner_name, NEW.repo_name, NEW.default_branch,
      NEW.commit_sha, NEW.test_profile, NEW.runner_image, NEW.execution, NEW.worker_pool_id,
      NEW.requested_by, NEW.created_at, NEW.deadline_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.task_id, OLD.agent_id,
      OLD.repository_id, OLD.connection_id, OLD.owner_name, OLD.repo_name, OLD.default_branch,
      OLD.commit_sha, OLD.test_profile, OLD.runner_image, OLD.execution, OLD.worker_pool_id,
      OLD.requested_by, OLD.created_at, OLD.deadline_at) THEN
    RAISE EXCEPTION 'a baseline check keeps the inputs it was requested with' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished baseline check cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'queued' AND NEW.status IN ('running','failed'))
    OR (OLD.status = 'running' AND NEW.status IN ('completed','failed'))) THEN
    RAISE EXCEPTION 'a baseline check cannot go from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  IF current_user = 'app_runtime' AND NEW IS DISTINCT FROM OLD AND NOT (
       NEW.status = 'failed' AND (OLD.status = 'queued' OR OLD.deadline_at <= now())) THEN
    RAISE EXCEPTION 'the API may only fail a baseline check that is queued or past its deadline'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION repository_baseline_checks_guard() FROM PUBLIC;
CREATE TRIGGER repository_baseline_checks_guard BEFORE UPDATE ON repository_baseline_checks
  FOR EACH ROW EXECUTE FUNCTION repository_baseline_checks_guard();
CREATE TRIGGER repository_baseline_checks_no_delete BEFORE DELETE ON repository_baseline_checks
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE repository_baseline_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_baseline_checks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON repository_baseline_checks FROM PUBLIC, app_runtime, aicos_worker;

-- ------------------------------------------------------------------ RLS: members
CREATE POLICY repository_baseline_checks_read ON repository_baseline_checks FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY repository_baseline_checks_request ON repository_baseline_checks FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND requested_by = auth.current_user_id());
CREATE POLICY repository_baseline_checks_fail ON repository_baseline_checks FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON repository_baseline_checks TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, task_id, agent_id, repository_id, connection_id,
              owner_name, repo_name, default_branch, commit_sha, runner_image, execution,
              worker_pool_id, requested_by) ON repository_baseline_checks TO app_runtime;
GRANT UPDATE (status, failure_reason, finished_at) ON repository_baseline_checks TO app_runtime;

-- ------------------------------------------------------------------ RLS: the check's worker
CREATE POLICY repository_baseline_checks_worker ON repository_baseline_checks FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND id = auth.current_run_id());
CREATE POLICY repository_baseline_checks_worker_update ON repository_baseline_checks FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND id = auth.current_run_id());
GRANT SELECT ON repository_baseline_checks TO aicos_worker;
GRANT UPDATE (status, report, log, log_sha256, failure_reason, started_at, finished_at)
  ON repository_baseline_checks TO aicos_worker;

-- The check's own connection (its status and credential reference), while the check is open.
CREATE POLICY connections_worker_baseline ON connections FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND id = (SELECT c.connection_id FROM repository_baseline_checks c
                    WHERE c.id = auth.current_run_id() AND c.status IN ('queued','running')));
-- Secrets of the check's company (a vault: repository credential), while the check is open.
CREATE POLICY tenant_secrets_worker_baseline_read ON tenant_secrets FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT c.company_id FROM repository_baseline_checks c
                            WHERE c.id = auth.current_run_id() AND c.status IN ('queued','running')));
CREATE POLICY tenant_secrets_worker_baseline_used ON tenant_secrets FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT c.company_id FROM repository_baseline_checks c
                            WHERE c.id = auth.current_run_id() AND c.status IN ('queued','running')))
  WITH CHECK (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT c.company_id FROM repository_baseline_checks c
                            WHERE c.id = auth.current_run_id() AND c.status IN ('queued','running')));
-- The pool the check runs on (its status and when it was last seen).
CREATE POLICY worker_pools_worker_baseline ON worker_pools FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND id = (SELECT c.worker_pool_id FROM repository_baseline_checks c
                    WHERE c.id = auth.current_run_id()));

-- ------------------------------------------------------------------ pool jobs of a check
ALTER TABLE pool_jobs ALTER COLUMN run_id DROP NOT NULL;
ALTER TABLE pool_jobs ADD COLUMN baseline_check_id uuid;
-- The new FK's validation reads every tenant's rows as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0078, 0079).
ALTER TABLE pool_jobs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE repository_baseline_checks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_baseline_check_fk
  FOREIGN KEY (tenant_id, company_id, baseline_check_id)
  REFERENCES repository_baseline_checks (tenant_id, company_id, id);
ALTER TABLE pool_jobs FORCE ROW LEVEL SECURITY;
ALTER TABLE repository_baseline_checks FORCE ROW LEVEL SECURITY;
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_one_owner
  CHECK (num_nonnulls(run_id, baseline_check_id) = 1);
ALTER TABLE pool_jobs DROP CONSTRAINT pool_jobs_kind_check;
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_kind_check
  CHECK (kind IN ('model_step','workspace_tool','run_tests','prepare_workspace','publish','baseline_tests'));
ALTER TABLE pool_jobs ADD CONSTRAINT pool_jobs_baseline_kind
  CHECK ((kind = 'baseline_tests') = (baseline_check_id IS NOT NULL));
CREATE UNIQUE INDEX pool_jobs_one_open_per_baseline_check ON pool_jobs (tenant_id, baseline_check_id)
  WHERE status IN ('queued','leased') AND baseline_check_id IS NOT NULL;

CREATE OR REPLACE FUNCTION pool_job_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.pool_id, NEW.run_id, NEW.baseline_check_id, NEW.seq, NEW.kind,
      NEW.input, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.pool_id, OLD.run_id, OLD.baseline_check_id,
                       OLD.seq, OLD.kind, OLD.input, OLD.created_at) THEN
    RAISE EXCEPTION 'a pool job keeps its run, pool, kind and input' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('completed','failed','expired','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'a finished pool job cannot change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempts < OLD.attempts THEN
    RAISE EXCEPTION 'pool job attempts only grow' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- A run's job passes the run's effect fence (0079); a check's job takes the check's deadline and
-- only while the check is running.
CREATE OR REPLACE FUNCTION pool_job_run_fence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text; v_deadline timestamptz;
BEGIN
  IF NEW.run_id IS NOT NULL THEN
    NEW.deadline_at := public.run_effect_fence(NEW.tenant_id, NEW.run_id);
    RETURN NEW;
  END IF;
  SELECT c.status, c.deadline_at INTO v_status, v_deadline
    FROM public.repository_baseline_checks c
   WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.baseline_check_id;
  IF v_status IS DISTINCT FROM 'running' THEN
    RAISE EXCEPTION 'baseline_check_not_running: the baseline check is not running'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF clock_timestamp() >= v_deadline THEN
    RAISE EXCEPTION 'baseline_check_deadline_passed: the baseline check''s time limit ended at %', v_deadline
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  NEW.deadline_at := v_deadline;
  RETURN NEW;
END $$;

CREATE POLICY pool_jobs_worker_baseline ON pool_jobs FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND baseline_check_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND baseline_check_id = auth.current_run_id()
              AND run_id IS NULL
              AND (company_id, pool_id) = (SELECT c.company_id, c.worker_pool_id
                                             FROM repository_baseline_checks c
                                            WHERE c.id = auth.current_run_id()));
GRANT INSERT (baseline_check_id) ON pool_jobs TO aicos_worker;
GRANT SELECT (baseline_check_id) ON pool_jobs TO app_runtime;
`.execute(db);
}
