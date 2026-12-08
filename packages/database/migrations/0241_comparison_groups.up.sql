/**
 * ADR-0246 (Cowork 18): comparison groups — two isolated attempts against one pinned brief, a
 * side-by-side comparison, one immutable selection, and a publication fence.
 *
 * - `comparison_groups`: one group per parent task and request. It pins the task's brief revision
 *   (the task `version`) and digest, its acceptance criteria and the common input digest, and
 *   the group cap: exactly the sum of its two attempts' reservations (checked at commit). Status
 *   moves `running` -> `selected` (a selection exists) or `stopped`, and `selected` -> `stopped`;
 *   `revision` advances on every change and is the If-Match token of selection and stop. One
 *   running group per task. UNIQUE (task, client request id) makes a replayed create return it.
 * - `comparison_attempts`: exactly two (ordinal 1 = A, 2 = B). Each attempt owns a comparison
 *   child task (source `comparison`, a copy of the parent brief on the same repository), the one
 *   run of that task (so the ordinary one-active-run guard is untouched), its employee, its staging
 *   namespace and its reservation (the run's cost ceiling). A child task takes no second run.
 * - `comparison_selections`: at most one per group (UNIQUE), insert-only. It binds the group
 *   revision, the chosen attempt and run, the run's terminal event and the exact output digest
 *   (the attempt's file manifest digest, ADR-0161). Only an eligible selector (an owner, an admin,
 *   or the parent task's reviewer) who opened that attempt's evidence at that digest selects.
 * - `comparison_evidence_opens`: the first open of an attempt's evidence at a digest, per person.
 * - `comparison_publications`: insert-only receipts, separate from the selection, of a parent-task
 *   run that started from the selected attempt's exact files (the normal publication path).
 *
 * Fences. `run_file_starts` may now name a source run of another task only when it is the
 * selected attempt of a group of that task, at the selected digest, in a group that was not
 * stopped; any other cross-task source (including a sibling attempt's) is refused. Attempt runs
 * never publish themselves (`comparison_publication_fence`, on publication authorizations) and
 * never attach publication evidence. `comparison_fence(tenant, run)` (SECURITY DEFINER) runs inside
 * `run_effect_fence()` after the 17c seat-generation fence: a stopped group stops its attempts and
 * its publication runs, and a selection stops the unselected attempt. Nothing here releases a
 * reservation: model spend of every attempt, the loser's included, settles once through the
 * ordinary spend ledger, and unresolved charges stay held for reconciliation.
 */

-- A comparison child task is created by the platform from the parent's brief.
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks DROP CONSTRAINT tasks_source_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_source_check
  CHECK (source IN ('human','capability_request','change_proposal','incident','tracker','blueprint',
                    'plan_draft','routine','comparison'));
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;

CREATE TABLE comparison_groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  brief_revision integer NOT NULL CHECK (brief_revision > 0),
  brief_digest text NOT NULL CHECK (brief_digest ~ '^sha256:[0-9a-f]{64}$'),
  criteria jsonb NOT NULL CHECK (jsonb_typeof(criteria) = 'array'),
  input_digest text NOT NULL CHECK (input_digest ~ '^sha256:[0-9a-f]{64}$'),
  cap_micros bigint NOT NULL CHECK (cap_micros > 0),
  status text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'selected', 'stopped')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  client_request_id text NOT NULL CHECK (client_request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  stopped_by uuid,
  stopped_at timestamptz,
  stop_reason text CHECK (char_length(stop_reason) BETWEEN 1 AND 1000),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CONSTRAINT comparison_group_request UNIQUE (tenant_id, task_id, client_request_id),
  CHECK ((status = 'stopped') = (stopped_at IS NOT NULL AND stopped_by IS NOT NULL)),
  CHECK (stop_reason IS NULL OR status = 'stopped'),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, stopped_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX comparison_groups_one_running ON comparison_groups (tenant_id, task_id)
  WHERE status = 'running';
CREATE INDEX comparison_groups_task ON comparison_groups (tenant_id, task_id, created_at DESC);

CREATE TABLE comparison_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  group_id uuid NOT NULL,
  ordinal smallint NOT NULL CHECK (ordinal IN (1, 2)),
  agent_id uuid NOT NULL,
  child_task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  staging_namespace text NOT NULL,
  reserved_micros bigint NOT NULL CHECK (reserved_micros > 0),
  input_digest text NOT NULL CHECK (input_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, group_id, ordinal),
  UNIQUE (tenant_id, child_task_id),
  UNIQUE (tenant_id, run_id),
  UNIQUE (tenant_id, group_id, id, run_id),
  CHECK (staging_namespace = 'comparison/' || group_id::text || '/' || ordinal::text),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES comparison_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id, child_task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, company_id, child_task_id, run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id)
);

CREATE TABLE comparison_selections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  group_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  run_id uuid NOT NULL,
  group_revision integer NOT NULL CHECK (group_revision > 0),
  terminal_seq integer NOT NULL CHECK (terminal_seq >= 0),
  output_digest text NOT NULL CHECK (output_digest ~ '^sha256:[0-9a-f]{64}$'),
  rationale text CHECK (char_length(rationale) BETWEEN 1 AND 2000),
  client_request_id text NOT NULL CHECK (client_request_id ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_digest text NOT NULL CHECK (request_digest ~ '^sha256:[0-9a-f]{64}$'),
  selected_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  CONSTRAINT comparison_one_selection UNIQUE (tenant_id, group_id),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES comparison_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, group_id, attempt_id, run_id)
    REFERENCES comparison_attempts (tenant_id, group_id, id, run_id),
  FOREIGN KEY (tenant_id, selected_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE comparison_evidence_opens (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  group_id uuid NOT NULL,
  attempt_id uuid NOT NULL,
  output_digest text NOT NULL CHECK (output_digest ~ '^sha256:[0-9a-f]{64}$'),
  opened_by uuid NOT NULL,
  opened_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, attempt_id, opened_by, output_digest),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES comparison_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, attempt_id) REFERENCES comparison_attempts (tenant_id, id),
  FOREIGN KEY (tenant_id, opened_by) REFERENCES memberships (tenant_id, user_id)
);

CREATE TABLE comparison_publications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  group_id uuid NOT NULL,
  selection_id uuid NOT NULL,
  task_id uuid NOT NULL,
  publication_run_id uuid NOT NULL,
  output_digest text NOT NULL CHECK (output_digest ~ '^sha256:[0-9a-f]{64}$'),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, publication_run_id),
  FOREIGN KEY (tenant_id, company_id, group_id) REFERENCES comparison_groups (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, selection_id) REFERENCES comparison_selections (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, publication_run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX comparison_publications_group ON comparison_publications (tenant_id, group_id, created_at);

-- Who selects: an owner or an admin, or a member who is the parent task's assigned reviewer.
CREATE FUNCTION comparison_selector(t uuid, task uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN
    RETURN auth.membership_role(t) IN ('owner', 'admin')
        OR (auth.membership_role(t) = 'member' AND EXISTS (
              SELECT 1 FROM tasks k WHERE k.tenant_id = t AND k.id = task
                 AND k.reviewer_user_id = auth.current_user_id()));
  END $$;
REVOKE ALL ON FUNCTION comparison_selector(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION comparison_selector(uuid, uuid) TO app_runtime;

-- Who stops: an eligible selector, or the member who started the group.
CREATE FUNCTION comparison_stopper(t uuid, grp uuid) RETURNS boolean
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
  AS $$ BEGIN
    RETURN EXISTS (SELECT 1 FROM comparison_groups g WHERE g.tenant_id = t AND g.id = grp
                     AND (comparison_selector(t, g.task_id)
                          OR (auth.membership_role(t) = 'member'
                              AND g.created_by = auth.current_user_id())));
  END $$;
REVOKE ALL ON FUNCTION comparison_stopper(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION comparison_stopper(uuid, uuid) TO app_runtime;

-- A group is started by the authenticated owner, admin or member over a task with a repository.
-- Its terms never change; its revision advances by one on every change; it is selected once
-- (with its selection recorded) and stopped once.
CREATE FUNCTION comparison_group_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.created_by IS DISTINCT FROM auth.current_user_id()
       OR auth.membership_role(NEW.tenant_id) NOT IN ('owner', 'admin', 'member') THEN
      RAISE EXCEPTION 'a comparison group is started by the authenticated owner, admin or member'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM tasks k WHERE k.tenant_id = NEW.tenant_id AND k.id = NEW.task_id
                      AND k.repository_id IS NOT NULL AND k.source <> 'comparison') THEN
      RAISE EXCEPTION 'a comparison group compares attempts at a task with a repository'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status <> 'running' OR NEW.revision <> 1 OR NEW.stopped_at IS NOT NULL THEN
      RAISE EXCEPTION 'a comparison group starts running at revision 1' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.project_id, NEW.task_id, NEW.brief_revision,
      NEW.brief_digest, NEW.criteria, NEW.input_digest, NEW.cap_micros, NEW.client_request_id,
      NEW.request_digest, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.project_id, OLD.task_id, OLD.brief_revision,
      OLD.brief_digest, OLD.criteria, OLD.input_digest, OLD.cap_micros, OLD.client_request_id,
      OLD.request_digest, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a comparison group''s brief, attempts and cap never change'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status = 'stopped' THEN
    RAISE EXCEPTION 'a stopped comparison group does not change' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'every comparison group change advances its revision by one'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'selected' THEN
    IF OLD.status <> 'running' OR NOT EXISTS (
         SELECT 1 FROM comparison_selections s
          WHERE s.tenant_id = NEW.tenant_id AND s.group_id = NEW.id) THEN
      RAISE EXCEPTION 'a comparison group is selected once, with its selection recorded'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status = 'stopped' THEN
    IF NEW.stopped_by IS DISTINCT FROM auth.current_user_id()
       OR NOT comparison_stopper(NEW.tenant_id, NEW.id) THEN
      RAISE EXCEPTION 'only an eligible selector or the person who started the group stops it'
        USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.status <> OLD.status THEN
    RAISE EXCEPTION 'a comparison group cannot move from % to %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_group_check() FROM PUBLIC;
CREATE TRIGGER comparison_groups_check BEFORE INSERT OR UPDATE ON comparison_groups
  FOR EACH ROW EXECUTE FUNCTION comparison_group_check();
CREATE TRIGGER comparison_groups_no_delete BEFORE DELETE ON comparison_groups
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- An attempt is recorded with its group, by the person who started it: a comparison child task of
-- this group (on the parent's repository, carrying the group's input digest) and the one run of
-- that task, by the attempt's employee.
CREATE FUNCTION comparison_attempt_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE v_group record;
BEGIN
  SELECT g.* INTO v_group FROM comparison_groups g
   WHERE g.tenant_id = NEW.tenant_id AND g.id = NEW.group_id;
  IF v_group.id IS NULL OR v_group.status <> 'running' OR v_group.revision <> 1
     OR v_group.created_by IS DISTINCT FROM auth.current_user_id() THEN
    RAISE EXCEPTION 'attempts are recorded when their group starts, by the person starting it'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.input_digest <> v_group.input_digest THEN
    RAISE EXCEPTION 'both attempts work from the group''s common inputs' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM tasks c JOIN tasks p ON p.tenant_id = c.tenant_id AND p.id = v_group.task_id
     WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.child_task_id AND c.source = 'comparison'
       AND c.source_ref = 'comparison-group:' || NEW.group_id::text
       AND c.project_id = p.project_id AND c.repository_id IS NOT DISTINCT FROM p.repository_id
  ) THEN
    RAISE EXCEPTION 'an attempt works on a comparison child task of its group, on the parent''s repository'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM agent_runs r
                  WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
                    AND r.task_id = NEW.child_task_id AND r.agent_id = NEW.agent_id) THEN
    RAISE EXCEPTION 'an attempt''s run is its child task''s run by its employee'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_attempt_check() FROM PUBLIC;
CREATE TRIGGER comparison_attempts_check BEFORE INSERT ON comparison_attempts
  FOR EACH ROW EXECUTE FUNCTION comparison_attempt_check();
CREATE TRIGGER comparison_attempts_immutable BEFORE UPDATE OR DELETE ON comparison_attempts
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- At commit a group has exactly two attempts (A and B) and its cap is their joint reservation.
CREATE FUNCTION comparison_group_shape() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE
  v_group uuid := (to_jsonb(NEW) ->> CASE WHEN TG_TABLE_NAME = 'comparison_groups' THEN 'id'
                                          ELSE 'group_id' END)::uuid;
  v_cap bigint; v_n integer; v_sum bigint;
BEGIN
  SELECT g.cap_micros INTO v_cap FROM comparison_groups g
   WHERE g.tenant_id = NEW.tenant_id AND g.id = v_group;
  SELECT count(*), coalesce(sum(a.reserved_micros), 0) INTO v_n, v_sum FROM comparison_attempts a
   WHERE a.tenant_id = NEW.tenant_id AND a.group_id = v_group;
  IF v_n <> 2 OR v_sum <> v_cap THEN
    RAISE EXCEPTION 'a comparison group has exactly two attempts whose reservations make its cap'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION comparison_group_shape() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER comparison_groups_shape AFTER INSERT ON comparison_groups
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION comparison_group_shape();
CREATE CONSTRAINT TRIGGER comparison_attempts_shape AFTER INSERT ON comparison_attempts
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION comparison_group_shape();

-- A comparison child task takes exactly one implementing run: its attempt's.
CREATE FUNCTION comparison_child_run_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.review_of_run_id IS NULL
     AND EXISTS (SELECT 1 FROM tasks k WHERE k.tenant_id = NEW.tenant_id AND k.id = NEW.task_id
                    AND k.source = 'comparison')
     AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.tenant_id = NEW.tenant_id
                    AND r.task_id = NEW.task_id AND r.review_of_run_id IS NULL) THEN
    RAISE EXCEPTION 'comparison_attempt_isolated: a comparison attempt''s task takes no further run'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_child_run_check() FROM PUBLIC;
CREATE TRIGGER agent_runs_comparison_child BEFORE INSERT ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION comparison_child_run_check();

-- A selection is recorded by an eligible selector of a running group at its current revision,
-- for an ended attempt whose evidence the selector opened at the selected digest.
CREATE FUNCTION comparison_selection_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE v_group record;
BEGIN
  SELECT g.* INTO v_group FROM comparison_groups g
   WHERE g.tenant_id = NEW.tenant_id AND g.id = NEW.group_id FOR UPDATE;
  IF NEW.selected_by IS DISTINCT FROM auth.current_user_id()
     OR NOT comparison_selector(NEW.tenant_id, v_group.task_id) THEN
    RAISE EXCEPTION 'only an owner, an admin or the task''s reviewer selects a result'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_group.status <> 'running' OR NEW.group_revision <> v_group.revision THEN
    RAISE EXCEPTION 'a selection is recorded against the running group''s current revision'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM agent_runs r
                  WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
                    AND r.state IN ('succeeded', 'failed', 'cancelled'))
     OR NOT EXISTS (SELECT 1 FROM run_events e
                     WHERE e.tenant_id = NEW.tenant_id AND e.run_id = NEW.run_id AND e.seq = NEW.terminal_seq
                       AND e.type IN ('RUN_COMPLETED', 'RUN_FAILED', 'RUN_CANCELLED', 'BUDGET_EXHAUSTED')) THEN
    RAISE EXCEPTION 'a selected attempt has ended at the named terminal event'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM comparison_evidence_opens o
                  WHERE o.tenant_id = NEW.tenant_id AND o.attempt_id = NEW.attempt_id
                    AND o.opened_by = NEW.selected_by AND o.output_digest = NEW.output_digest) THEN
    RAISE EXCEPTION 'comparison_evidence_unopened: the selector opens the attempt''s evidence first'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_selection_check() FROM PUBLIC;
CREATE TRIGGER comparison_selections_check BEFORE INSERT ON comparison_selections
  FOR EACH ROW EXECUTE FUNCTION comparison_selection_check();
CREATE TRIGGER comparison_selections_immutable BEFORE UPDATE OR DELETE ON comparison_selections
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE FUNCTION comparison_open_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW.opened_by IS DISTINCT FROM auth.current_user_id() OR NOT EXISTS (
       SELECT 1 FROM comparison_attempts a WHERE a.tenant_id = NEW.tenant_id
          AND a.id = NEW.attempt_id AND a.group_id = NEW.group_id) THEN
    RAISE EXCEPTION 'an open is recorded by the authenticated person for an attempt of the group'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_open_check() FROM PUBLIC;
CREATE TRIGGER comparison_evidence_opens_check BEFORE INSERT ON comparison_evidence_opens
  FOR EACH ROW EXECUTE FUNCTION comparison_open_check();
CREATE TRIGGER comparison_evidence_opens_immutable BEFORE UPDATE OR DELETE ON comparison_evidence_opens
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER comparison_publications_immutable BEFORE UPDATE OR DELETE ON comparison_publications
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE comparison_groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE comparison_groups FORCE ROW LEVEL SECURITY;
ALTER TABLE comparison_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE comparison_attempts FORCE ROW LEVEL SECURITY;
ALTER TABLE comparison_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE comparison_selections FORCE ROW LEVEL SECURITY;
ALTER TABLE comparison_evidence_opens ENABLE ROW LEVEL SECURITY;
ALTER TABLE comparison_evidence_opens FORCE ROW LEVEL SECURITY;
ALTER TABLE comparison_publications ENABLE ROW LEVEL SECURITY;
ALTER TABLE comparison_publications FORCE ROW LEVEL SECURITY;

-- Groups, attempts, selections, opens and publication receipts are visible to every active member
-- of the tenant (as the task and its runs are).
CREATE POLICY comparison_groups_read ON comparison_groups FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY comparison_groups_insert ON comparison_groups FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());
CREATE POLICY comparison_groups_update ON comparison_groups FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (comparison_selector(tenant_id, task_id) OR created_by = auth.current_user_id()))
  WITH CHECK (tenant_id = auth.current_tenant_id());
CREATE POLICY comparison_attempts_read ON comparison_attempts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY comparison_attempts_insert ON comparison_attempts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY comparison_selections_read ON comparison_selections FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY comparison_selections_insert ON comparison_selections FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND selected_by = auth.current_user_id());
CREATE POLICY comparison_evidence_opens_read ON comparison_evidence_opens FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY comparison_evidence_opens_insert ON comparison_evidence_opens FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND opened_by = auth.current_user_id());
CREATE POLICY comparison_publications_read ON comparison_publications FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY comparison_publications_insert ON comparison_publications FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id());

REVOKE ALL ON comparison_groups, comparison_attempts, comparison_selections,
  comparison_evidence_opens, comparison_publications FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT,
  INSERT (id, tenant_id, company_id, project_id, task_id, brief_revision, brief_digest, criteria,
          input_digest, cap_micros, client_request_id, request_digest, created_by),
  UPDATE (status, revision, stopped_by, stopped_at, stop_reason)
  ON comparison_groups TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, project_id, group_id, ordinal, agent_id, child_task_id, run_id,
          staging_namespace, reserved_micros, input_digest)
  ON comparison_attempts TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, group_id, attempt_id, run_id, group_revision, terminal_seq,
          output_digest, rationale, client_request_id, request_digest, selected_by)
  ON comparison_selections TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, group_id, attempt_id, output_digest, opened_by)
  ON comparison_evidence_opens TO app_runtime;
GRANT SELECT,
  INSERT (tenant_id, company_id, group_id, selection_id, task_id, publication_run_id,
          output_digest, created_by)
  ON comparison_publications TO app_runtime;

-- The root write-back path. A run starts from files of its own task, or — the selected result
-- of a comparison group of its task — from the selected attempt's exact files. The same-task
-- foreign key becomes a company-scoped run key plus this check.
DO $$
DECLARE v_name text;
BEGIN
  SELECT c.conname INTO v_name FROM pg_constraint c
   WHERE c.conrelid = 'run_file_starts'::regclass AND c.contype = 'f'
     AND c.conkey = ARRAY(SELECT a.attnum FROM pg_attribute a
                           WHERE a.attrelid = 'run_file_starts'::regclass
                             AND a.attname IN ('tenant_id', 'company_id', 'task_id', 'source_run_id')
                           ORDER BY array_position(ARRAY['tenant_id','company_id','task_id','source_run_id'], a.attname::text))::smallint[];
  IF v_name IS NULL THEN
    RAISE EXCEPTION 'run_file_starts source foreign key not found';
  END IF;
  EXECUTE format('ALTER TABLE run_file_starts DROP CONSTRAINT %I', v_name);
END $$;
-- Validating the new key reads both tables as the owner: lift FORCE for the statement only.
ALTER TABLE run_file_starts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE run_file_starts ADD CONSTRAINT run_file_starts_source_run_fkey
  FOREIGN KEY (tenant_id, company_id, source_run_id) REFERENCES agent_runs (tenant_id, company_id, id);
ALTER TABLE run_file_starts FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

CREATE FUNCTION run_file_start_source_check() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE v_attempt record; v_group record; v_sel record; v_task uuid;
BEGIN
  SELECT a.* INTO v_attempt FROM comparison_attempts a
   WHERE a.tenant_id = NEW.tenant_id AND a.run_id = NEW.source_run_id;
  IF v_attempt.id IS NULL THEN
    SELECT r.task_id INTO v_task FROM agent_runs r
     WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.source_run_id;
    IF v_task IS DISTINCT FROM NEW.task_id THEN
      RAISE EXCEPTION 'a run starts from files of a run of its own task'
        USING ERRCODE = 'foreign_key_violation';
    END IF;
    RETURN NEW;
  END IF;
  SELECT g.* INTO v_group FROM comparison_groups g
   WHERE g.tenant_id = NEW.tenant_id AND g.id = v_attempt.group_id FOR SHARE;
  IF v_group.task_id IS DISTINCT FROM NEW.task_id THEN
    RAISE EXCEPTION 'comparison_attempt_isolated: an attempt''s files enter only its group''s task, as the selected result'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_group.status = 'stopped' THEN
    RAISE EXCEPTION 'comparison_group_stopped: the comparison group was stopped; nothing of it is published'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT s.* INTO v_sel FROM comparison_selections s
   WHERE s.tenant_id = NEW.tenant_id AND s.group_id = v_group.id;
  IF v_sel.id IS NULL OR v_sel.run_id <> NEW.source_run_id THEN
    RAISE EXCEPTION 'comparison_not_selected: only the selected attempt''s result is published'
      USING ERRCODE = 'check_violation';
  END IF;
  IF v_sel.output_digest <> NEW.manifest_digest OR v_sel.terminal_seq <> NEW.source_terminal_seq THEN
    RAISE EXCEPTION 'comparison_selection_stale: the files are not the selected output'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_file_start_source_check() FROM PUBLIC;
CREATE TRIGGER run_file_starts_source_check BEFORE INSERT ON run_file_starts
  FOR EACH ROW EXECUTE FUNCTION run_file_start_source_check();

-- The publication receipt of a selected result, separate from the selection.
CREATE FUNCTION comparison_publication_receipt() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  INSERT INTO comparison_publications (tenant_id, company_id, group_id, selection_id, task_id,
         publication_run_id, output_digest, created_by)
  SELECT s.tenant_id, s.company_id, s.group_id, s.id, NEW.task_id, NEW.run_id, s.output_digest,
         NEW.created_by
    FROM comparison_selections s
   WHERE s.tenant_id = NEW.tenant_id AND s.run_id = NEW.source_run_id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION comparison_publication_receipt() FROM PUBLIC;
CREATE TRIGGER run_file_starts_comparison_receipt AFTER INSERT ON run_file_starts
  FOR EACH ROW EXECUTE FUNCTION comparison_publication_receipt();

-- Whether a run may still act for a comparison: NULL when it may (or is not part of one),
-- 'stopped' when its group was stopped (an attempt, or a run publishing the selected result),
-- 'not_selected' when another attempt of its group was selected.
CREATE FUNCTION comparison_run_status(p_tenant uuid, p_run uuid) RETURNS text
  LANGUAGE plpgsql STABLE SET search_path = public, pg_temp
AS $$
DECLARE v record;
BEGIN
  SELECT g.status, s.run_id AS winner INTO v
    FROM comparison_attempts a
    JOIN comparison_groups g ON g.tenant_id = a.tenant_id AND g.id = a.group_id
    LEFT JOIN comparison_selections s ON s.tenant_id = g.tenant_id AND s.group_id = g.id
   WHERE a.tenant_id = p_tenant AND a.run_id = p_run;
  IF FOUND THEN
    IF v.status = 'stopped' THEN
      RETURN 'stopped';
    END IF;
    IF v.winner IS NOT NULL AND v.winner <> p_run THEN
      RETURN 'not_selected';
    END IF;
    RETURN NULL;
  END IF;
  IF EXISTS (SELECT 1 FROM run_file_starts f
               JOIN comparison_attempts a ON a.tenant_id = f.tenant_id AND a.run_id = f.source_run_id
               JOIN comparison_groups g ON g.tenant_id = a.tenant_id AND g.id = a.group_id
              WHERE f.tenant_id = p_tenant AND f.run_id = p_run AND g.status = 'stopped') THEN
    RETURN 'stopped';
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION comparison_run_status(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION comparison_run_status(uuid, uuid) TO app_runtime;

-- The comparison fence, read as the owner under narrowly scoped definer policies.
CREATE POLICY comparison_groups_fence ON comparison_groups FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'comparison-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY comparison_attempts_fence ON comparison_attempts FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'comparison-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY comparison_selections_fence ON comparison_selections FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'comparison-fence'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY run_file_starts_comparison_fence ON run_file_starts FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'comparison-fence'
         AND tenant_id = auth.current_tenant_id());

CREATE FUNCTION comparison_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_status text;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'comparison-fence', true);
  v_status := public.comparison_run_status(p_tenant, p_run);
  PERFORM set_config('app.definer', v_prev, true);
  IF v_status = 'stopped' THEN
    RAISE EXCEPTION 'run_effect_refused: comparison_group_stopped: the comparison group this run works for was stopped; no further effect is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_status = 'not_selected' THEN
    RAISE EXCEPTION 'run_effect_refused: comparison_not_selected: another attempt of this comparison group was selected; no further effect is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION comparison_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION comparison_fence(uuid, uuid) TO aicos_worker, app_runtime;

-- An attempt run never publishes itself: its result enters publication only as the selected
-- result, through a run of the parent task. Checked for publication authorizations (the worker's
-- publication path) and publication evidence attachments.
CREATE FUNCTION comparison_publication_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_attempt boolean;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'comparison-fence', true);
  v_attempt := EXISTS (SELECT 1 FROM public.comparison_attempts a
                        WHERE a.tenant_id = p_tenant AND a.run_id = p_run);
  PERFORM set_config('app.definer', v_prev, true);
  IF v_attempt THEN
    RAISE EXCEPTION 'run_effect_refused: comparison_attempt_unpublished: a comparison attempt does not publish itself; select it, then publish it from its task'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION comparison_publication_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION comparison_publication_fence(uuid, uuid) TO aicos_worker, app_runtime;

CREATE FUNCTION comparison_publication_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_TABLE_NAME <> 'run_effect_authorizations' OR NEW.kind = 'publication' THEN
    PERFORM public.comparison_publication_fence(NEW.tenant_id, NEW.run_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION comparison_publication_guard() FROM PUBLIC;
CREATE TRIGGER run_effect_authorizations_comparison BEFORE INSERT ON run_effect_authorizations
  FOR EACH ROW EXECUTE FUNCTION comparison_publication_guard();
CREATE TRIGGER task_publication_evidence_comparison BEFORE INSERT ON task_publication_evidence
  FOR EACH ROW EXECUTE FUNCTION comparison_publication_guard();

-- Migration 0240's body (0224 plus the 17c seat-generation fence), plus the comparison fence.
CREATE OR REPLACE FUNCTION run_effect_fence(p_tenant uuid, p_run uuid) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_state text; v_cancel timestamptz; v_deadline timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('run_effect:' || p_run::text, 0));
  SELECT r.state, r.cancel_requested_at, r.deadline_at INTO v_state, v_cancel, v_deadline
    FROM public.agent_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run;
  -- A run outside the caller's scope: the row's own policy (or the ledger) refuses the insert.
  IF v_state IS NULL THEN
    RETURN NULL;
  END IF;
  IF v_cancel IS NOT NULL THEN
    RAISE EXCEPTION 'run_cancel_requested: cancellation of this run was requested at %; no further effect is authorized', v_cancel
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_state NOT IN ('queued','running') THEN
    RAISE EXCEPTION 'run_effect_refused: the run already ended (%); no effect is authorized', v_state
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_deadline IS NOT NULL AND clock_timestamp() >= v_deadline THEN
    RAISE EXCEPTION 'run_deadline_passed: the run''s time limit ended at %; no further effect is authorized', v_deadline
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  -- ADR-0202: the fleet stop applies before any tenant-level decision.
  PERFORM public.platform_stop_fence();
  PERFORM public.company_admission_fence(p_tenant, p_run);
  -- ADR-0199 (migration 0182): quarantined knowledge stops exposed runs.
  PERFORM public.knowledge_quarantine_fence(p_tenant, p_run);
  PERFORM public.mandate_fence(p_tenant, p_run);
  -- ADR-0230 (migration 0224): an ended, expired or parent-stopped delegation stops its child.
  PERFORM public.team_assignment_fence(p_tenant, p_run);
  -- ADR-0230 (migration 0240): a superseded seat generation or a removed seat stops its runs.
  PERFORM public.team_seat_fence(p_tenant, p_run);
  -- ADR-0246 (migration 0241): a stopped comparison group, or another attempt's selection.
  PERFORM public.comparison_fence(p_tenant, p_run);
  RETURN v_deadline;
END $$;
