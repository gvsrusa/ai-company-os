/**
 * ADR-0197: an independent, read-only review of one finished run's published change.
 *
 * - `agent_runs.review_of_run_id`: set only on a review run; names the finished run it reviews
 *   (same task, same company). A review run is a separate child work item: it is excluded from
 *   the one-live-run-per-task index, so the implementing task keeps its own lifecycle, and at
 *   most one review per reviewed run is live at a time.
 * - `run_review_bundles`: the evidence frozen when the review was requested (base/head commit,
 *   changed files with their recorded contents, the last test log, acceptance criteria) and its
 *   digest. The reviewer reads only this pinned input. Immutable.
 * - `run_review_findings`: what the reviewer reported, each tied to the reviewed head commit and,
 *   where given, a file/line or criterion. Immutable; written only by the review run itself.
 * - `auth.current_run_owns_task()` is false for a review run, so finishing a review never moves
 *   the reviewed task.
 * - Reads: active members (RLS). Writes: bundles by members who may start runs (the API), findings
 *   by the worker under the review run's own envelope.
 */
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;

ALTER TABLE agent_runs ADD COLUMN review_of_run_id uuid;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_review_of
  FOREIGN KEY (tenant_id, company_id, review_of_run_id) REFERENCES agent_runs (tenant_id, company_id, id);
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_review_not_self
  CHECK (review_of_run_id IS DISTINCT FROM id);
DROP INDEX agent_runs_one_live_per_task;
CREATE UNIQUE INDEX agent_runs_one_live_per_task ON agent_runs (tenant_id, task_id)
  WHERE state IN ('queued','running') AND review_of_run_id IS NULL;
CREATE UNIQUE INDEX agent_runs_one_live_review ON agent_runs (tenant_id, review_of_run_id)
  WHERE state IN ('queued','running') AND review_of_run_id IS NOT NULL;
GRANT INSERT (review_of_run_id) ON agent_runs TO app_runtime;

CREATE TABLE run_review_bundles (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  reviewed_run_id uuid NOT NULL,
  base_sha text NOT NULL CHECK (base_sha ~ '^[0-9a-f]{40}$'),
  head_sha text NOT NULL CHECK (head_sha ~ '^[0-9a-f]{40}$'),
  bundle jsonb NOT NULL CHECK (jsonb_typeof(bundle) = 'object' AND octet_length(bundle::text) <= 262144),
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, run_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reviewed_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX run_review_bundles_reviewed ON run_review_bundles (tenant_id, reviewed_run_id, created_at DESC);

CREATE TABLE run_review_findings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 49),
  severity text NOT NULL CHECK (severity IN ('high','medium','low')),
  path text CHECK (length(path) BETWEEN 1 AND 1024),
  line integer CHECK (line > 0),
  criterion text CHECK (length(criterion) BETWEEN 1 AND 500),
  message text NOT NULL CHECK (length(message) BETWEEN 1 AND 2000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, run_id, ordinal),
  FOREIGN KEY (tenant_id, run_id) REFERENCES run_review_bundles (tenant_id, run_id)
);

ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

CREATE TRIGGER run_review_bundles_immutable BEFORE UPDATE OR DELETE ON run_review_bundles
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER run_review_findings_immutable BEFORE UPDATE OR DELETE ON run_review_findings
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_review_bundles ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_review_bundles FORCE ROW LEVEL SECURITY;
ALTER TABLE run_review_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_review_findings FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_review_bundles, run_review_findings FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY run_review_bundles_read ON run_review_bundles FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_review_bundles_write ON run_review_bundles FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id());
CREATE POLICY run_review_bundles_worker ON run_review_bundles FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
GRANT SELECT ON run_review_bundles TO app_runtime, aicos_worker;
GRANT INSERT (tenant_id, company_id, run_id, reviewed_run_id, base_sha, head_sha, bundle, digest, created_by)
  ON run_review_bundles TO app_runtime;

CREATE POLICY run_review_findings_read ON run_review_findings FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_review_findings_worker ON run_review_findings FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
GRANT SELECT ON run_review_findings TO app_runtime, aicos_worker;
GRANT INSERT (tenant_id, company_id, run_id, ordinal, severity, path, line, criterion, message)
  ON run_review_findings TO aicos_worker;

CREATE OR REPLACE FUNCTION auth.current_run_owns_task() RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_task uuid; v_review uuid; v_owner uuid; v_found boolean;
BEGIN
  PERFORM set_config('app.definer', 'run-task-owner', true);
  SELECT r.task_id, r.review_of_run_id INTO v_task, v_review FROM public.agent_runs r
   WHERE r.id = auth.current_run_id() AND r.tenant_id = auth.current_tenant_id();
  SELECT t.run_id INTO v_owner FROM public.task_transitions t
   WHERE t.tenant_id = auth.current_tenant_id() AND t.task_id = v_task AND t.to_state = 'running'
   ORDER BY t.created_at DESC, t.id DESC LIMIT 1;
  v_found := FOUND;
  PERFORM set_config('app.definer', '', true);
  -- A review run never owns the task it reviews (ADR-0197).
  IF v_review IS NOT NULL THEN RETURN false; END IF;
  -- A task with no recorded move into running predates run-linked transitions: the run owns it.
  RETURN v_task IS NOT NULL AND (NOT v_found OR v_owner IS NOT DISTINCT FROM auth.current_run_id());
END $$;
