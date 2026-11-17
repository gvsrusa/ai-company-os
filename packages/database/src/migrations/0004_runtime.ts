import { sql, type Kysely } from 'kysely';

/**
 * M3 agent runtime (SAD §10, PRD RUN-001..006, RUN-010/011, ORG-002..004, WORK-005).
 *
 * - Persistent agent identities are separate from immutable per-run records (RUN-001).
 * - Tasks follow the SAD §9.1 state machine; every transition is appended to task_transitions.
 * - The worker connects as `aicos_worker`. Its RLS policies bind it to ONE run: the run id in
 *   `app.run_id` (set from an HMAC-verified work envelope, ADR-0023), that run's task, agent,
 *   company policy and that company's catalog. It cannot see or touch anything else.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
DO $$ BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO aicos_worker', current_database());
END $$;

CREATE FUNCTION auth.current_run_id() RETURNS uuid
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT nullif(current_setting('app.run_id', true), '')::uuid $$;

-- ------------------------------------------------------------------ agents and policy
CREATE TABLE agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  department_id uuid,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  role_title text NOT NULL CHECK (length(role_title) BETWEEN 1 AND 200),
  instructions text NOT NULL CHECK (length(instructions) BETWEEN 1 AND 20000),
  instructions_digest text NOT NULL CHECK (instructions_digest ~ '^sha256:[0-9a-f]{64}$'),
  allowed_tools text[] NOT NULL DEFAULT '{}',
  model_route text NOT NULL CHECK (model_route ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]+$'),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','retired')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, slug),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id),
  FOREIGN KEY (tenant_id, company_id, department_id) REFERENCES departments (tenant_id, company_id, id)
);
CREATE TRIGGER agents_versioned BEFORE UPDATE ON agents FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

CREATE TABLE execution_policies (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  allowed_tools text[] NOT NULL DEFAULT '{}',
  allowed_model_routes text[] NOT NULL DEFAULT '{}',
  max_steps integer NOT NULL CHECK (max_steps BETWEEN 1 AND 50),
  max_tool_calls integer NOT NULL CHECK (max_tool_calls BETWEEN 0 AND 100),
  max_total_tokens integer NOT NULL CHECK (max_total_tokens BETWEEN 1000 AND 2000000),
  max_duration_seconds integer NOT NULL CHECK (max_duration_seconds BETWEEN 10 AND 7200),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);

-- ------------------------------------------------------------------ work
CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 10000),
  acceptance_criteria jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(acceptance_criteria) = 'array'),
  state text NOT NULL DEFAULT 'proposed'
    CHECK (state IN ('proposed','ready','running','blocked','in_review','accepted','failed','cancelled')),
  assignee_agent_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, assignee_agent_id) REFERENCES agents (tenant_id, company_id, id)
);
CREATE INDEX tasks_project_idx ON tasks (tenant_id, project_id, created_at, id);
CREATE TRIGGER tasks_versioned BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();

-- Database-level guard for the SAD §9.1 state machine (defense in depth for the API and worker):
-- only listed transitions are possible, and the worker role can never accept, cancel or
-- reopen work (WORK-005).
CREATE FUNCTION task_state_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  pair text := OLD.state || '>' || NEW.state;
BEGIN
  IF NEW.state = OLD.state THEN RETURN NEW; END IF;
  IF pair NOT IN ('proposed>ready','proposed>cancelled','ready>running','ready>cancelled','ready>blocked',
                  'running>in_review','running>failed','running>blocked','running>ready',
                  'blocked>ready','blocked>cancelled','in_review>accepted','in_review>ready',
                  'failed>ready','failed>cancelled') THEN
    RAISE EXCEPTION 'illegal task transition %', pair USING ERRCODE = 'check_violation';
  END IF;
  IF current_user = 'aicos_worker' AND pair NOT IN ('running>in_review','running>failed','running>ready','running>blocked') THEN
    RAISE EXCEPTION 'worker may not perform task transition %', pair USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tasks_state_guard BEFORE UPDATE OF state ON tasks FOR EACH ROW EXECUTE FUNCTION task_state_guard();

CREATE TABLE task_transitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  from_state text NOT NULL,
  to_state text NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('human','agent','service')),
  actor_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 2000),
  run_id uuid,
  correlation_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id)
);
CREATE INDEX task_transitions_task_idx ON task_transitions (tenant_id, task_id, created_at);

-- ------------------------------------------------------------------ execution
CREATE TABLE agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  project_id uuid NOT NULL,
  task_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  agent_version integer NOT NULL,
  instructions_digest text NOT NULL,
  model_provider text NOT NULL,
  model_id text NOT NULL,
  adapter_id text NOT NULL,
  workflow_id text NOT NULL UNIQUE,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','succeeded','failed','cancelled')),
  outcome text CHECK (outcome IN ('completed_unverified','failed','cancelled','budget_exhausted','dispatch_failed')),
  limits jsonb NOT NULL,
  effective_tools text[] NOT NULL,
  usage jsonb NOT NULL DEFAULT '{"steps":0,"toolCalls":0,"promptTokens":0,"completionTokens":0}'::jsonb,
  output text CHECK (length(output) <= 20000),
  failure_reason text CHECK (length(failure_reason) <= 2000),
  initiated_by uuid NOT NULL,
  cancel_requested_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  UNIQUE (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, project_id) REFERENCES projects (tenant_id, company_id, id),
  CHECK ((state IN ('succeeded','failed','cancelled')) = (outcome IS NOT NULL AND ended_at IS NOT NULL))
);
CREATE INDEX agent_runs_task_idx ON agent_runs (tenant_id, task_id, created_at);
-- At most one live run per task.
CREATE UNIQUE INDEX agent_runs_one_live_per_task ON agent_runs (tenant_id, task_id) WHERE state IN ('queued','running');

CREATE TABLE run_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 0),
  type text NOT NULL CHECK (type IN ('RUN_QUEUED','RUN_STARTED','MODEL_REQUESTED','MODEL_COMPLETED','MODEL_FAILED',
    'TOOL_REQUESTED','TOOL_ALLOWED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED','BUDGET_EXHAUSTED',
    'RUN_CANCELLED','RUN_FAILED','RUN_COMPLETED')),
  schema_version integer NOT NULL DEFAULT 1,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, run_id, seq),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);
CREATE TRIGGER run_events_immutable BEFORE UPDATE OR DELETE ON run_events FOR EACH ROW EXECUTE FUNCTION immutable_row();
CREATE TRIGGER task_transitions_immutable BEFORE UPDATE OR DELETE ON task_transitions FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- ------------------------------------------------------------------ RLS: API runtime (members)
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agents','execution_policies','tasks','task_transitions','agent_runs','run_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;

REVOKE ALL ON agents, execution_policies, tasks, task_transitions, agent_runs, run_events FROM PUBLIC, app_runtime;
GRANT SELECT, INSERT, UPDATE (name, role_title, instructions, instructions_digest, allowed_tools, model_route, status, department_id) ON agents TO app_runtime;
GRANT SELECT, INSERT, UPDATE (allowed_tools, allowed_model_routes, max_steps, max_tool_calls, max_total_tokens, max_duration_seconds, updated_by, updated_at) ON execution_policies TO app_runtime;
GRANT SELECT, INSERT, UPDATE (title, description, acceptance_criteria, state, assignee_agent_id) ON tasks TO app_runtime;
GRANT SELECT, INSERT ON task_transitions, run_events TO app_runtime;
GRANT SELECT, INSERT, UPDATE (state, outcome, failure_reason, ended_at, cancel_requested_at) ON agent_runs TO app_runtime;
CREATE FUNCTION bump_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
CREATE TRIGGER execution_policies_versioned BEFORE UPDATE ON execution_policies FOR EACH ROW EXECUTE FUNCTION bump_version();

-- ------------------------------------------------------------------ RLS: worker (one run only)
-- Every worker policy is anchored on auth.current_run_id(); the agent_runs policy itself only
-- exposes that single row, so the subqueries below cannot reach any other run.
CREATE POLICY agent_runs_worker ON agent_runs FOR ALL TO aicos_worker
  USING (id = auth.current_run_id() AND tenant_id = auth.current_tenant_id())
  WITH CHECK (id = auth.current_run_id() AND tenant_id = auth.current_tenant_id());
CREATE POLICY run_events_worker ON run_events FOR ALL TO aicos_worker
  USING (run_id = auth.current_run_id() AND tenant_id = auth.current_tenant_id())
  WITH CHECK (run_id = auth.current_run_id() AND tenant_id = auth.current_tenant_id());
CREATE POLICY tasks_worker ON tasks FOR ALL TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY task_transitions_worker ON task_transitions FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id())
              AND actor_type = 'agent' AND actor_id = (SELECT r.agent_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY agents_worker ON agents FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND id = (SELECT r.agent_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY audit_events_worker ON audit_events FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND actor_type = 'agent'
              AND actor_id = (SELECT r.agent_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
CREATE POLICY outbox_events_worker ON outbox_events FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT count(*) FROM agent_runs r WHERE r.id = auth.current_run_id()) = 1);

DO $$
DECLARE t text;
BEGIN
  -- Read-only company-scoped access for tools: the run's company only.
  FOREACH t IN ARRAY ARRAY['execution_policies','projects','applications','interfaces','interface_versions','data_assets'] LOOP
    EXECUTE format($p$CREATE POLICY %I ON %I FOR SELECT TO aicos_worker
      USING (tenant_id = auth.current_tenant_id()
             AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()))$p$,
      t || '_worker', t);
  END LOOP;
END $$;

GRANT USAGE ON SCHEMA public, auth TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.current_tenant_id(), auth.current_run_id() TO aicos_worker;
GRANT SELECT ON agents, execution_policies, projects, applications, interfaces, interface_versions, data_assets TO aicos_worker;
GRANT SELECT, UPDATE (state, outcome, usage, output, failure_reason, started_at, ended_at, adapter_id) ON agent_runs TO aicos_worker;
GRANT SELECT, UPDATE (state) ON tasks TO aicos_worker;
GRANT SELECT, INSERT ON run_events TO aicos_worker;
GRANT INSERT ON task_transitions, audit_events, outbox_events TO aicos_worker;
GRANT EXECUTE ON FUNCTION auth.current_run_id() TO app_runtime;
`.execute(db);
}
