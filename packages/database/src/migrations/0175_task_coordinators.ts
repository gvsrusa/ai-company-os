import { sql, type Kysely } from 'kysely';

/**
 * ADR-0192: the person responsible for moving an open task forward (its coordinator).
 *
 * - `task_coordinator_assignments`: an append-only record of who agreed to get a task ready. The
 *   latest row (highest `revision`) names the task's coordinator; a task with no row is
 *   unclaimed (every existing task stays unclaimed until a person takes it). Each row records the
 *   coordinator, the coordinator before it (set by the database from the latest row, null for the
 *   first), the member who made the assignment (as themselves) and when. `revision` is the
 *   compare-and-set token (If-Match; "0" while unclaimed): the database accepts a row only as the
 *   next revision of its task, and `UNIQUE (tenant_id, task_id, revision)` lets exactly one of two
 *   racing claims stand.
 * - The coordinator is an active member who may change tasks (owner, admin, member); a member
 *   suspended later stays named (the FK keeps the membership) until someone replaces them. A row
 *   is accepted only while the task is open (not accepted or cancelled), read under a share lock
 *   on the task row so a racing acceptance or cancellation is either seen or waits.
 * - Coordination is not execution or review authority and is not part of the task: no task
 *   column, version, run, run authorization or reviewer changes with it.
 * - Writes need an active owner, admin or member writing as themselves; every active member
 *   reads. Rows are never updated or deleted.
 *
 * The FKs are declared on an empty table, but the referenced tables are FORCE RLS; relaxed for
 * the owner inside this migration's transaction only (0105, 0125). Functions are plpgsql.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE task_coordinator_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  coordinator_id uuid NOT NULL,
  previous_coordinator_id uuid,
  assigned_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, task_id, revision),
  CHECK (previous_coordinator_id IS NULL OR coordinator_id <> previous_coordinator_id),
  FOREIGN KEY (tenant_id, company_id, project_id, task_id)
    REFERENCES tasks (tenant_id, company_id, project_id, id),
  FOREIGN KEY (tenant_id, coordinator_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, previous_coordinator_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, assigned_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX task_coordinator_assignments_latest
  ON task_coordinator_assignments (tenant_id, task_id, revision DESC);
CREATE INDEX task_coordinator_assignments_coordinator
  ON task_coordinator_assignments (tenant_id, coordinator_id);

ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- Only an open task, as its next revision, to an active member who may change tasks.
CREATE FUNCTION task_coordinator_assignment_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_state text; v_latest record; m record;
BEGIN
  SELECT t.state INTO v_state FROM public.tasks t
   WHERE t.tenant_id = NEW.tenant_id AND t.company_id = NEW.company_id
     AND t.project_id = NEW.project_id AND t.id = NEW.task_id FOR SHARE;
  IF v_state IS NULL OR v_state IN ('accepted','cancelled') THEN
    RAISE EXCEPTION 'a task coordinator is assigned only while the task is open'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT a.revision, a.coordinator_id INTO v_latest FROM public.task_coordinator_assignments a
   WHERE a.tenant_id = NEW.tenant_id AND a.task_id = NEW.task_id
   ORDER BY a.revision DESC LIMIT 1;
  IF NEW.revision IS DISTINCT FROM coalesce(v_latest.revision, 0) + 1 THEN
    RAISE EXCEPTION 'a task coordinator assignment is the next revision of its task'
      USING ERRCODE = 'unique_violation';
  END IF;
  NEW.previous_coordinator_id := v_latest.coordinator_id;
  SELECT role, state INTO m FROM public.memberships
   WHERE tenant_id = NEW.tenant_id AND user_id = NEW.coordinator_id;
  IF m.state IS DISTINCT FROM 'active' OR m.role NOT IN ('owner','admin','member') THEN
    RAISE EXCEPTION 'a task coordinator is an active member who may change tasks'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.created_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION task_coordinator_assignment_guard() FROM PUBLIC;
CREATE TRIGGER task_coordinator_assignments_guard BEFORE INSERT ON task_coordinator_assignments
  FOR EACH ROW EXECUTE FUNCTION task_coordinator_assignment_guard();
CREATE TRIGGER task_coordinator_assignments_immutable
  BEFORE UPDATE OR DELETE ON task_coordinator_assignments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE task_coordinator_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE task_coordinator_assignments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON task_coordinator_assignments FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY task_coordinator_assignments_read ON task_coordinator_assignments
  FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY task_coordinator_assignments_write ON task_coordinator_assignments
  FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND assigned_by = auth.current_user_id());
GRANT SELECT ON task_coordinator_assignments TO app_runtime;
GRANT INSERT (tenant_id, company_id, project_id, task_id, revision, coordinator_id, assigned_by)
  ON task_coordinator_assignments TO app_runtime;
`.execute(db);
}
