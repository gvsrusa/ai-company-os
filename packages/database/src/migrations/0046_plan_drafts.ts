import { sql, type Kysely } from 'kysely';

/**
 * Task plan drafts from an objective (ADR-0059).
 *
 * - `plan_drafts` snapshots what was planned from: the objective at a version, the linked
 *   project, the planner (agent at a version, instructions), the model routes and the budget of
 *   the company execution policy. Scope and snapshot columns never change; every update is a
 *   new version (If-Match on edit and apply).
 * - Status: draft > generating (handed to the worker) > ready | failed; ready > applied.
 *   `failed` and `applied` are final. The worker may only finish its own generation.
 * - The planning run is bound by `planning_run_id`: the worker connects as aicos_worker with
 *   app.run_id = planning_run_id and sees only that draft (and the company model endpoints its
 *   routes name). It has no access to tasks, objectives or anything else.
 * - `plan_draft_tasks` are model-proposed tasks (untrusted data) a person edits while the draft
 *   is ready. Apply turns selected ones into `proposed` tasks (source plan_draft) and records
 *   the created task id once; rows are never deleted.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE plan_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  objective_id uuid NOT NULL,
  objective_version integer NOT NULL CHECK (objective_version > 0),
  objective_title text NOT NULL CHECK (length(objective_title) BETWEEN 1 AND 300),
  objective_description text NOT NULL CHECK (length(objective_description) <= 5000),
  project_id uuid NOT NULL,
  project_name text NOT NULL CHECK (length(project_name) BETWEEN 1 AND 200),
  agent_id uuid NOT NULL,
  agent_version integer NOT NULL CHECK (agent_version > 0),
  planner_name text NOT NULL CHECK (length(planner_name) BETWEEN 1 AND 200),
  planner_instructions text NOT NULL CHECK (length(planner_instructions) BETWEEN 1 AND 20000),
  model_routes text[] NOT NULL CHECK (cardinality(model_routes) BETWEEN 1 AND 10),
  limits jsonb NOT NULL CHECK (jsonb_typeof(limits) = 'object'),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','generating','ready','failed','applied')),
  planning_run_id uuid NOT NULL UNIQUE,
  model_route text CHECK (length(model_route) <= 200),
  usage jsonb NOT NULL DEFAULT '{"promptTokens":0,"completionTokens":0,"costMicros":0}'::jsonb
    CHECK (jsonb_typeof(usage) = 'object'),
  failure_reason text CHECK (length(failure_reason) <= 2000),
  generated_at timestamptz,
  applied_at timestamptz,
  applied_by uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  updated_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, objective_id) REFERENCES objectives (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  CHECK ((status = 'failed') = (failure_reason IS NOT NULL)),
  CHECK ((status = 'applied') = (applied_at IS NOT NULL AND applied_by IS NOT NULL))
);
CREATE INDEX plan_drafts_objective_idx ON plan_drafts (tenant_id, objective_id, created_at DESC, id);

CREATE FUNCTION plan_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.objective_id, NEW.objective_version, NEW.objective_title,
      NEW.objective_description, NEW.project_id, NEW.project_name, NEW.agent_id, NEW.agent_version,
      NEW.planner_name, NEW.planner_instructions, NEW.model_routes, NEW.limits, NEW.planning_run_id,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.objective_id, OLD.objective_version, OLD.objective_title,
      OLD.objective_description, OLD.project_id, OLD.project_name, OLD.agent_id, OLD.agent_version,
      OLD.planner_name, OLD.planner_instructions, OLD.model_routes, OLD.limits, OLD.planning_run_id,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a plan draft keeps its scope and snapshot' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('failed','applied') THEN
    RAISE EXCEPTION 'a % plan draft is final', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF pair NOT IN ('draft>generating','draft>failed','generating>ready','generating>failed','ready>applied') THEN
      RAISE EXCEPTION 'illegal plan draft transition %', pair USING ERRCODE = 'check_violation';
    END IF;
    IF current_user = 'aicos_worker' AND pair NOT IN ('generating>ready','generating>failed') THEN
      RAISE EXCEPTION 'worker may not perform plan draft transition %', pair USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER plan_drafts_guard BEFORE UPDATE ON plan_drafts FOR EACH ROW EXECUTE FUNCTION plan_draft_guard();
CREATE TRIGGER plan_drafts_no_delete BEFORE DELETE ON plan_drafts FOR EACH ROW EXECUTE FUNCTION immutable_row();

CREATE TABLE plan_draft_tasks (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  key text NOT NULL CHECK (key ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  position integer NOT NULL CHECK (position BETWEEN 0 AND 99),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 10000),
  acceptance_criteria jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(acceptance_criteria) = 'array' AND jsonb_array_length(acceptance_criteria) <= 20),
  depends_on text[] NOT NULL DEFAULT '{}' CHECK (cardinality(depends_on) <= 30),
  selected boolean NOT NULL DEFAULT true,
  created_task_id uuid,
  PRIMARY KEY (tenant_id, draft_id, key),
  UNIQUE (tenant_id, draft_id, position),
  CHECK (NOT (key = ANY (depends_on))),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, created_task_id) REFERENCES tasks (tenant_id, company_id, id)
);

-- Proposed tasks are written while the draft is generating, edited while it is ready; the
-- created task is recorded once.
CREATE FUNCTION plan_draft_task_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s text;
BEGIN
  SELECT status INTO s FROM plan_drafts WHERE id = NEW.draft_id AND tenant_id = NEW.tenant_id;
  IF TG_OP = 'INSERT' THEN
    IF s IS DISTINCT FROM 'generating' THEN
      RAISE EXCEPTION 'proposed tasks are added only while the draft is generating' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_task_id IS NOT NULL THEN
      RAISE EXCEPTION 'a proposed task starts without a created task' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.company_id, NEW.draft_id, NEW.key, NEW.position)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.draft_id, OLD.key, OLD.position) THEN
    RAISE EXCEPTION 'a proposed task keeps its draft, key and position' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.created_task_id IS NOT NULL THEN
    RAISE EXCEPTION 'an applied proposed task is final' USING ERRCODE = 'check_violation';
  END IF;
  IF s IS DISTINCT FROM 'ready' THEN
    RAISE EXCEPTION 'proposed tasks are edited only while the draft is ready' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER plan_draft_tasks_guard BEFORE INSERT OR UPDATE ON plan_draft_tasks
  FOR EACH ROW EXECUTE FUNCTION plan_draft_task_guard();
CREATE TRIGGER plan_draft_tasks_no_delete BEFORE DELETE ON plan_draft_tasks
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Tasks created by applying a plan draft say so (WORK-002 provenance).
ALTER TABLE tasks DROP CONSTRAINT tasks_source_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_source_check
  CHECK (source IN ('human','capability_request','change_proposal','incident','tracker','blueprint','plan_draft'));

-- ------------------------------------------------------------------ RLS: people
ALTER TABLE plan_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_tasks FORCE ROW LEVEL SECURITY;

CREATE POLICY plan_drafts_read ON plan_drafts FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY plan_drafts_insert ON plan_drafts FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id() AND updated_by = auth.current_user_id());
CREATE POLICY plan_drafts_update ON plan_drafts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));

CREATE POLICY plan_draft_tasks_read ON plan_draft_tasks FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY plan_draft_tasks_update ON plan_draft_tasks FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member'));

REVOKE ALL ON plan_drafts, plan_draft_tasks FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (status, failure_reason, updated_by, applied_at, applied_by) ON plan_drafts TO app_runtime;
GRANT SELECT, UPDATE (title, description, acceptance_criteria, depends_on, selected, created_task_id)
  ON plan_draft_tasks TO app_runtime;

-- ------------------------------------------------------------------ RLS: the planning run
CREATE POLICY plan_drafts_worker_read ON plan_drafts FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND planning_run_id = auth.current_run_id());
CREATE POLICY plan_drafts_worker_update ON plan_drafts FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND planning_run_id = auth.current_run_id())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND planning_run_id = auth.current_run_id());
CREATE POLICY plan_draft_tasks_worker_insert ON plan_draft_tasks FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND EXISTS (SELECT 1 FROM plan_drafts d
                          WHERE d.id = plan_draft_tasks.draft_id AND d.company_id = plan_draft_tasks.company_id
                            AND d.planning_run_id = auth.current_run_id()));
GRANT SELECT, UPDATE (status, failure_reason, model_route, usage, generated_at) ON plan_drafts TO aicos_worker;
GRANT INSERT ON plan_draft_tasks TO aicos_worker;

-- Endpoints of the draft's company that one of the planning run's recorded routes names.
CREATE POLICY model_endpoints_worker_planning ON model_endpoints FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM plan_drafts d, unnest(d.model_routes) mr
                     WHERE d.planning_run_id = auth.current_run_id() AND d.company_id = model_endpoints.company_id
                       AND mr LIKE 'openai-compatible:' || model_endpoints.alias || ':%'));
`.execute(db);
}
