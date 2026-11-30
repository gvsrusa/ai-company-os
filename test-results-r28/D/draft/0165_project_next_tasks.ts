import { sql, type Kysely } from 'kysely';

/**
 * ADR-0182: a project's "Next task", the founder's or team's decision about which open task
 * matters next. One row per project, kept apart from the task itself so choosing (or changing)
 * the next task never changes the task's version (a run authorization binds the task version).
 *
 * - `project_next_tasks`: one row per project, created on the first choice and never deleted.
 *   `task_id` names an open task of the same project (composite FK onto the new
 *   tasks (tenant_id, company_id, project_id, id) key) or is NULL once cleared. Every change bumps
 *   `version`, the compare-and-set token (If-Match; "0" while no row exists). `updated_by` is the
 *   member who chose or cleared it (as themselves); `cleared_state` says the task's acceptance
 *   or cancellation cleared it.
 * - The choice is written only for a task that is not accepted or cancelled, read under a share
 *   lock on the task row, so a racing acceptance or cancellation either waits for the choice
 *   (and then clears it) or is seen by it (and the choice is refused).
 * - `project_next_task_on_close()`: AFTER UPDATE OF state on tasks; a task reaching accepted or
 *   cancelled clears the choice naming it in the same transaction, whoever closed it (a member,
 *   the tracker sync's service principal). SECURITY DEFINER under `app.definer =
 *   'project-next-task'`, seeing only the current tenant's rows.
 * - Owners, admins and members write (task.write); every active member reads.
 *
 * The new table is empty, the tasks key is an index build (not planned under RLS), and every
 * function is plpgsql, so nothing reads a FORCE RLS table at create time.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE tasks ADD CONSTRAINT tasks_project_key UNIQUE (tenant_id, company_id, project_id, id);

CREATE TABLE project_next_tasks (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  cleared_state text CHECK (cleared_state IN ('accepted','cancelled')),
  PRIMARY KEY (tenant_id, project_id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  CHECK (task_id IS NULL OR cleared_state IS NULL)
);
CREATE INDEX project_next_tasks_task_idx ON project_next_tasks (tenant_id, task_id)
  WHERE task_id IS NOT NULL;

CREATE FUNCTION project_next_task_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_state text;
  v_close boolean := current_setting('app.definer', true) = 'project-next-task'
                     AND current_user = 'aicos_owner';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.tenant_id, NEW.company_id, NEW.project_id) IS DISTINCT FROM
       (OLD.tenant_id, OLD.company_id, OLD.project_id) THEN
      RAISE EXCEPTION 'a project next task keeps its project' USING ERRCODE = 'check_violation';
    END IF;
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := 1;
  END IF;
  NEW.updated_at := clock_timestamp();
  IF v_close THEN
    IF NEW.task_id IS NOT NULL THEN
      RAISE EXCEPTION 'closing a task only clears the next task' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  NEW.cleared_state := NULL;
  IF NEW.task_id IS NOT NULL THEN
    SELECT t.state INTO v_state FROM public.tasks t
     WHERE t.tenant_id = NEW.tenant_id AND t.id = NEW.task_id FOR SHARE;
    IF v_state IS NULL OR v_state IN ('accepted','cancelled') THEN
      RAISE EXCEPTION 'the next task is an open task of the project' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION project_next_task_guard() FROM PUBLIC;
CREATE TRIGGER project_next_tasks_guard BEFORE INSERT OR UPDATE ON project_next_tasks
  FOR EACH ROW EXECUTE FUNCTION project_next_task_guard();
CREATE TRIGGER project_next_tasks_no_delete BEFORE DELETE ON project_next_tasks
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE project_next_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_next_tasks FORCE ROW LEVEL SECURITY;
REVOKE ALL ON project_next_tasks FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY project_next_tasks_read ON project_next_tasks FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY project_next_tasks_insert ON project_next_tasks FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND updated_by = auth.current_user_id());
CREATE POLICY project_next_tasks_update ON project_next_tasks FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND updated_by = auth.current_user_id());
GRANT SELECT, INSERT (tenant_id, company_id, project_id, task_id, updated_by),
  UPDATE (task_id, updated_by) ON project_next_tasks TO app_runtime;

-- The close trigger's definer: only while it clears, only the current tenant's rows.
CREATE POLICY project_next_tasks_close ON project_next_tasks FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'project-next-task'
         AND tenant_id = auth.current_tenant_id())
  WITH CHECK (current_setting('app.definer', true) = 'project-next-task'
              AND tenant_id = auth.current_tenant_id() AND task_id IS NULL);

CREATE FUNCTION project_next_task_on_close() RETURNS trigger
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE v_prev text := coalesce(current_setting('app.definer', true), '');
BEGIN
  IF NEW.state IS DISTINCT FROM OLD.state AND NEW.state IN ('accepted','cancelled') THEN
    PERFORM set_config('app.definer', 'project-next-task', true);
    UPDATE public.project_next_tasks n
       SET task_id = NULL, cleared_state = NEW.state
     WHERE n.tenant_id = NEW.tenant_id AND n.project_id = NEW.project_id AND n.task_id = NEW.id;
    PERFORM set_config('app.definer', v_prev, true);
  END IF;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION project_next_task_on_close() FROM PUBLIC;
CREATE TRIGGER tasks_project_next_task_close AFTER UPDATE OF state ON tasks
  FOR EACH ROW EXECUTE FUNCTION project_next_task_on_close();
`.execute(db);
}
