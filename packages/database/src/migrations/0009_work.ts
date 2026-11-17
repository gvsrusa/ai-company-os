import { sql, type Kysely } from 'kysely';

/**
 * Organization structure, objectives, generic task dependencies and task provenance
 * (PRD ORG-002, ORG-003, WORK-002; SAD §7, §9.1).
 *
 * - Departments form a tree (parent in the same company, cycles refused by a trigger) and may
 *   name a manager, who must hold a membership in the tenant (the API also requires it active).
 * - Agents gain a reporting line (same company, acyclic); retirement is terminal.
 * - Objectives are versioned company goals; projects may point at one objective.
 * - Tasks record a reviewer (a tenant member), a source and a source reference. When a reviewer
 *   is set, only that person can accept the task, checked here as well as in the API.
 * - Members may remove generic dependencies (DELETE on task_dependencies).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The owner is subject to FORCE RLS, which would hide rows from foreign-key validation and the
-- provenance backfill below. Row security is relaxed for the owner only inside this migration's
-- transaction and restored at the end (the runtime roles are never affected).
ALTER TABLE departments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE projects NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_requests NO FORCE ROW LEVEL SECURITY;
ALTER TABLE change_proposals NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ departments (ORG-002)
ALTER TABLE departments
  ADD COLUMN parent_department_id uuid,
  ADD COLUMN manager_user_id uuid,
  ADD COLUMN version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT departments_not_own_parent CHECK (parent_department_id IS NULL OR parent_department_id <> id),
  ADD CONSTRAINT departments_parent_fk FOREIGN KEY (tenant_id, company_id, parent_department_id)
    REFERENCES departments (tenant_id, company_id, id),
  ADD CONSTRAINT departments_manager_fk FOREIGN KEY (tenant_id, manager_user_id)
    REFERENCES memberships (tenant_id, user_id);
CREATE INDEX departments_parent_idx ON departments (tenant_id, parent_department_id);
CREATE TRIGGER departments_versioned BEFORE UPDATE ON departments FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- Refuses a parent edge that would close a loop. The per-company advisory lock serializes
-- concurrent re-parenting so two transactions cannot each add half of a cycle.
CREATE FUNCTION department_acyclic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_department_id IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('departments:' || NEW.company_id::text, 0));
  IF EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT NEW.parent_department_id
      UNION
      SELECT d.parent_department_id FROM departments d JOIN up ON d.id = up.id
       WHERE d.tenant_id = NEW.tenant_id AND d.parent_department_id IS NOT NULL
    ) SELECT 1 FROM up WHERE id = NEW.id
  ) THEN
    RAISE EXCEPTION 'department hierarchy would create a cycle' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER departments_acyclic BEFORE INSERT OR UPDATE OF parent_department_id ON departments
  FOR EACH ROW EXECUTE FUNCTION department_acyclic();

-- ------------------------------------------------------------------ agents (ORG-002)
ALTER TABLE agents
  ADD COLUMN reports_to_agent_id uuid,
  ADD CONSTRAINT agents_not_own_manager CHECK (reports_to_agent_id IS NULL OR reports_to_agent_id <> id),
  ADD CONSTRAINT agents_reports_to_fk FOREIGN KEY (tenant_id, company_id, reports_to_agent_id)
    REFERENCES agents (tenant_id, company_id, id);

CREATE FUNCTION agent_reporting_acyclic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.reports_to_agent_id IS NULL THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('agents:' || NEW.company_id::text, 0));
  IF EXISTS (
    WITH RECURSIVE up(id) AS (
      SELECT NEW.reports_to_agent_id
      UNION
      SELECT a.reports_to_agent_id FROM agents a JOIN up ON a.id = up.id
       WHERE a.tenant_id = NEW.tenant_id AND a.reports_to_agent_id IS NOT NULL
    ) SELECT 1 FROM up WHERE id = NEW.id
  ) THEN
    RAISE EXCEPTION 'agent reporting line would create a cycle' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agents_reporting_acyclic BEFORE INSERT OR UPDATE OF reports_to_agent_id ON agents
  FOR EACH ROW EXECUTE FUNCTION agent_reporting_acyclic();

-- Retirement is terminal: a retired agent's status never changes again.
CREATE FUNCTION agent_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'retired' AND NEW.status IS DISTINCT FROM 'retired' THEN
    RAISE EXCEPTION 'a retired agent cannot be reactivated' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER agents_status_guard BEFORE UPDATE OF status ON agents FOR EACH ROW EXECUTE FUNCTION agent_status_guard();

-- ------------------------------------------------------------------ objectives (ORG-003)
CREATE TABLE objectives (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 5000),
  owner_user_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed','active','achieved','abandoned')),
  target_date date,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, owner_user_id) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX objectives_company_idx ON objectives (tenant_id, company_id, created_at, id);
CREATE TRIGGER objectives_versioned BEFORE UPDATE ON objectives FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

CREATE FUNCTION objective_status_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF pair NOT IN ('proposed>active','proposed>abandoned','active>achieved','active>abandoned') THEN
    RAISE EXCEPTION 'illegal objective transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER objectives_status_guard BEFORE UPDATE OF status ON objectives FOR EACH ROW EXECUTE FUNCTION objective_status_guard();

ALTER TABLE projects
  ADD COLUMN objective_id uuid,
  ADD CONSTRAINT projects_objective_fk FOREIGN KEY (tenant_id, company_id, objective_id)
    REFERENCES objectives (tenant_id, company_id, id);
CREATE INDEX projects_objective_idx ON projects (tenant_id, objective_id) WHERE objective_id IS NOT NULL;

-- ------------------------------------------------------------------ task provenance (WORK-002)
ALTER TABLE tasks
  ADD COLUMN reviewer_user_id uuid,
  ADD COLUMN source text NOT NULL DEFAULT 'human'
    CHECK (source IN ('human','capability_request','change_proposal','incident','tracker','blueprint')),
  ADD COLUMN source_ref text CHECK (length(source_ref) BETWEEN 1 AND 500),
  ADD CONSTRAINT tasks_reviewer_fk FOREIGN KEY (tenant_id, reviewer_user_id)
    REFERENCES memberships (tenant_id, user_id);
CREATE INDEX task_dependencies_depends_on_idx ON task_dependencies (tenant_id, depends_on_task_id);

-- Same cycle rule as 0007, now serialized per company so two concurrent edges cannot each close
-- half of a loop (the API checks first for a clear 409; this is the backstop).
CREATE OR REPLACE FUNCTION task_dependency_acyclic() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('task_dependencies:' || NEW.company_id::text, 0));
  IF EXISTS (
    WITH RECURSIVE reach(id) AS (
      SELECT NEW.depends_on_task_id
      UNION
      SELECT d.depends_on_task_id FROM task_dependencies d JOIN reach r ON d.task_id = r.id WHERE d.tenant_id = NEW.tenant_id
    ) SELECT 1 FROM reach WHERE id = NEW.task_id
  ) THEN
    RAISE EXCEPTION 'task dependency would create a cycle' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- Backfill provenance for work created by earlier flows.
UPDATE tasks t SET source = 'capability_request', source_ref = cr.id::text
  FROM capability_requests cr WHERE cr.provider_task_id = t.id AND cr.tenant_id = t.tenant_id;
UPDATE tasks t SET source = 'change_proposal', source_ref = cp.id::text
  FROM change_proposals cp, jsonb_array_elements(cp.known_consumers) k
 WHERE k->>'migrationTaskId' = t.id::text AND cp.tenant_id = t.tenant_id;

-- Reviewer-only acceptance (WORK-002), in the database as well as the API.
CREATE FUNCTION task_reviewer_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Nested so roles that never accept (the worker) never evaluate the caller identity.
  IF NEW.state = 'accepted' AND OLD.state IS DISTINCT FROM 'accepted' AND NEW.reviewer_user_id IS NOT NULL THEN
    IF NEW.reviewer_user_id IS DISTINCT FROM auth.current_user_id() THEN
      RAISE EXCEPTION 'only the assigned reviewer can accept this task' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_reviewer_guard BEFORE UPDATE OF state ON tasks FOR EACH ROW EXECUTE FUNCTION task_reviewer_guard();

-- ------------------------------------------------------------------ RLS + grants
ALTER TABLE objectives ENABLE ROW LEVEL SECURITY;
ALTER TABLE objectives FORCE ROW LEVEL SECURITY;
CREATE POLICY objectives_runtime ON objectives FOR ALL TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON objectives FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (title, description, owner_user_id, status, target_date) ON objectives TO app_runtime;
GRANT UPDATE (name, parent_department_id, manager_user_id) ON departments TO app_runtime;
GRANT UPDATE (reports_to_agent_id) ON agents TO app_runtime;
GRANT UPDATE (objective_id) ON projects TO app_runtime;
GRANT UPDATE (reviewer_user_id) ON tasks TO app_runtime;
GRANT DELETE ON task_dependencies TO app_runtime;

ALTER TABLE departments FORCE ROW LEVEL SECURITY;
ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE projects FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE capability_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE change_proposals FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
`.execute(db);
}
