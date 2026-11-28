import { sql, type Kysely } from 'kysely';

/**
 * Repository test profiles and rework that continues from a reviewed pull request (ADR-0074).
 *
 * Test profiles:
 * - `repository_test_profiles`: the owner- or admin-selected test runner of one repository
 *   (`node_test` or `python_unittest`, each a fixed command in a pinned sandbox image chosen by
 *   the worker, never a command line from a person) and its timeout. Versioned (If-Match); no row
 *   means the platform default (`node_test`, version 0).
 * - `agent_runs.test_profile`: the profile snapshotted by the database when a run is created,
 *   whichever path creates it (manual start, run intent, plan launch). The worker runs exactly
 *   that profile at pre-publication; a later change of the profile does not reach queued runs.
 *
 * Continuation:
 * - `rework_continuations`: a rework transition (in_review → ready) may pin one pull request of
 *   the SAME task (composite FK) — its repository, number, head SHA, branches and base commit as
 *   recorded when the reviewer sent the work back. The next run (which snapshots that transition
 *   as its feedback) starts its workspace at the pinned head and publishes a linked replacement
 *   pull request for the original base branch. Immutable; the worker reads only the row of the
 *   transition its run snapshotted.
 * - `pull_requests.continues_pull_request_id`: the replacement names the pull request it
 *   continues (same task, composite FK); both stay, with their own review history.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ test profiles
CREATE TABLE repository_test_profiles (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  runner text NOT NULL CHECK (runner IN ('node_test','python_unittest')),
  timeout_seconds integer NOT NULL CHECK (timeout_seconds BETWEEN 30 AND 600),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, repository_id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE TRIGGER repository_test_profiles_versioned BEFORE UPDATE ON repository_test_profiles
  FOR EACH ROW EXECUTE FUNCTION bump_version();

ALTER TABLE repository_test_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE repository_test_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY repository_test_profiles_read ON repository_test_profiles FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY repository_test_profiles_insert ON repository_test_profiles FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
CREATE POLICY repository_test_profiles_update ON repository_test_profiles FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')
              AND updated_by = auth.current_user_id());
REVOKE ALL ON repository_test_profiles FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE ON repository_test_profiles TO app_runtime;

ALTER TABLE agent_runs ADD COLUMN test_profile jsonb
  CHECK (test_profile IS NULL OR (jsonb_typeof(test_profile) = 'object' AND octet_length(test_profile::text) <= 1000));

-- The snapshot is the database's, from the task's repository at insert time: a value supplied
-- by the inserting role is replaced. Runs of tasks without a repository have none.
CREATE FUNCTION agent_runs_test_profile_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  repo uuid;
BEGIN
  SELECT t.repository_id INTO repo FROM tasks t WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.task_id;
  IF repo IS NULL THEN
    NEW.test_profile := NULL;
    RETURN NEW;
  END IF;
  SELECT jsonb_build_object('repositoryId', p.repository_id, 'runner', p.runner,
                            'version', p.version, 'timeoutSeconds', p.timeout_seconds)
    INTO NEW.test_profile
    FROM repository_test_profiles p WHERE p.tenant_id = NEW.tenant_id AND p.repository_id = repo;
  IF NEW.test_profile IS NULL THEN
    NEW.test_profile := jsonb_build_object('repositoryId', repo, 'runner', 'node_test',
                                           'version', 0, 'timeoutSeconds', 120);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agent_runs_test_profile_snapshot BEFORE INSERT ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION agent_runs_test_profile_snapshot();

-- ------------------------------------------------------------------ continuation
-- Validating the new foreign key reads pull_requests as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0016 and 0044).
ALTER TABLE pull_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pull_requests ADD CONSTRAINT pull_requests_task_scope_uniq UNIQUE (tenant_id, company_id, task_id, id);
ALTER TABLE pull_requests ADD COLUMN continues_pull_request_id uuid,
  ADD CONSTRAINT pull_requests_continues_fk FOREIGN KEY (tenant_id, company_id, task_id, continues_pull_request_id)
    REFERENCES pull_requests (tenant_id, company_id, task_id, id),
  ADD CONSTRAINT pull_requests_continues_other CHECK (continues_pull_request_id IS DISTINCT FROM id);
ALTER TABLE pull_requests FORCE ROW LEVEL SECURITY;

CREATE TABLE rework_continuations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  transition_id uuid NOT NULL,
  pull_request_id uuid NOT NULL,
  -- Snapshot of the pull request as the reviewer sent it back.
  repository_id uuid NOT NULL,
  pr_number integer NOT NULL CHECK (pr_number > 0),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  head_branch text NOT NULL CHECK (length(head_branch) BETWEEN 1 AND 255),
  base_branch text NOT NULL CHECK (length(base_branch) BETWEEN 1 AND 255),
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transition_id),
  FOREIGN KEY (tenant_id, company_id, task_id, transition_id) REFERENCES task_transitions (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, pull_request_id) REFERENCES pull_requests (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id)
);
CREATE TRIGGER rework_continuations_immutable BEFORE UPDATE OR DELETE ON rework_continuations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE rework_continuations ENABLE ROW LEVEL SECURITY;
ALTER TABLE rework_continuations FORCE ROW LEVEL SECURITY;
CREATE POLICY rework_continuations_read ON rework_continuations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY rework_continuations_insert ON rework_continuations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
-- The worker reads the continuation of the one feedback transition its run snapshotted.
CREATE POLICY rework_continuations_worker ON rework_continuations FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND transition_id = (SELECT r.feedback_transition_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
REVOKE ALL ON rework_continuations FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON rework_continuations TO app_runtime;
GRANT SELECT ON rework_continuations TO aicos_worker;
`.execute(db);
}
