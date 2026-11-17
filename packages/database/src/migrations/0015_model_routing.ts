import { sql, type Kysely } from 'kysely';

/**
 * Model routing, cost budgets and run authorization context (PRD RUN-003, RUN-007..011, NFR-010,
 * OPS-002). ADR-0034.
 *
 * - agents.model_routes: an ordered list (preferred first) replaces the single model_route.
 * - execution_policies: a cost budget in integer micro-dollars, a routing mode (ordered or
 *   observed) and the sandbox network policy, recorded as 'none' (the only value accepted).
 * - model_endpoints: company-scoped OpenAI-compatible endpoints. The base URL is https, or http
 *   on a loopback host only; the credential is a tenant-namespaced secret reference (ADR-0028).
 *   Prices are integer micro-dollars per 1000 tokens.
 * - model_call_stats: one row per model call, written by the run-bound worker, read by members
 *   for observed routing (the last 50 calls per route of the same company).
 * - agent_runs: the ordered route candidates, routing mode, agent-runtime package version and
 *   authorization context (connections, grants and policy version the run may use).
 * - run_events: MODEL_FALLBACK.
 * - Carry-over (ADR-0033): the worker's lapsed-request read and close policies are narrowed to
 *   merge requests for pull requests of the run's own task.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The owner is subject to FORCE RLS, which would hide rows from the backfills and constraint
-- validation below. Row security is relaxed for the owner only inside this migration's
-- transaction and restored at the end (the runtime roles are never affected).
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE execution_policies NO FORCE ROW LEVEL SECURITY;
ALTER TABLE run_events NO FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ agents: ordered routes
ALTER TABLE agents ADD COLUMN model_routes text[];
UPDATE agents SET model_routes = ARRAY[model_route];
ALTER TABLE agents ALTER COLUMN model_routes SET NOT NULL;
ALTER TABLE agents DROP COLUMN model_route;
CREATE FUNCTION valid_model_routes(r text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT cardinality(r) BETWEEN 1 AND 5
           AND NOT EXISTS (SELECT 1 FROM unnest(r) x WHERE x IS NULL OR x !~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$')
           AND cardinality(r) = (SELECT count(DISTINCT x) FROM unnest(r) x) $$;
REVOKE ALL ON FUNCTION valid_model_routes(text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION valid_model_routes(text[]) TO app_runtime;
ALTER TABLE agents ADD CONSTRAINT agents_model_routes_check CHECK (valid_model_routes(model_routes));
GRANT UPDATE (model_routes) ON agents TO app_runtime;

-- ------------------------------------------------------------------ policy: cost, routing, network
ALTER TABLE execution_policies
  ADD COLUMN max_cost_micros bigint NOT NULL DEFAULT 1000000 CHECK (max_cost_micros BETWEEN 0 AND 1000000000000),
  ADD COLUMN routing text NOT NULL DEFAULT 'ordered' CHECK (routing IN ('ordered','observed')),
  ADD COLUMN sandbox_network text NOT NULL DEFAULT 'none' CHECK (sandbox_network = 'none');
GRANT UPDATE (max_cost_micros, routing) ON execution_policies TO app_runtime;

-- ------------------------------------------------------------------ endpoints
CREATE TABLE model_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  alias text NOT NULL CHECK (alias ~ '^[a-z0-9][a-z0-9-]{1,39}$'),
  base_url text NOT NULL CHECK (length(base_url) <= 500 AND (
    base_url ~ '^https://[^/?#@[:space:]]+(/[^?#[:space:]]*)?$'
    OR base_url ~ '^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:[0-9]{1,5})?(/[^?#[:space:]]*)?$')),
  credential_ref text CHECK (credential_ref ~ '^env:[A-Z][A-Z0-9_]{2,63}$'),
  price_per_1k_prompt_micros integer NOT NULL CHECK (price_per_1k_prompt_micros BETWEEN 0 AND 1000000000),
  price_per_1k_completion_micros integer NOT NULL CHECK (price_per_1k_completion_micros BETWEEN 0 AND 1000000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  UNIQUE (tenant_id, company_id, alias),
  FOREIGN KEY (tenant_id, company_id) REFERENCES companies (tenant_id, id)
);
CREATE TRIGGER model_endpoints_versioned BEFORE UPDATE ON model_endpoints FOR EACH ROW EXECUTE FUNCTION versioned_row_guard();
CREATE FUNCTION model_endpoint_scope_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.company_id, NEW.alias) IS DISTINCT FROM (OLD.company_id, OLD.alias) THEN
    RAISE EXCEPTION 'a model endpoint keeps its company and alias' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER model_endpoints_scope BEFORE UPDATE ON model_endpoints FOR EACH ROW EXECUTE FUNCTION model_endpoint_scope_guard();

-- ------------------------------------------------------------------ runs
ALTER TABLE agent_runs
  ADD COLUMN model_routes text[] NOT NULL DEFAULT '{}',
  ADD COLUMN routing text NOT NULL DEFAULT 'ordered' CHECK (routing IN ('ordered','observed')),
  ADD COLUMN adapter_version text NOT NULL DEFAULT 'pending' CHECK (length(adapter_version) <= 100),
  ADD COLUMN authz_ctx jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(authz_ctx) = 'object');
-- Historic runs keep their recorded limits unchanged (no cost limit existed; the API reports
-- null). Their usage gains costMicros 0: no metered cost was ever incurred before 0015.
UPDATE agent_runs SET model_routes = ARRAY[model_provider || ':' || model_id],
  usage = usage || '{"costMicros": 0}'::jsonb;
ALTER TABLE agent_runs ALTER COLUMN usage SET DEFAULT '{"steps":0,"toolCalls":0,"promptTokens":0,"completionTokens":0,"costMicros":0}'::jsonb;
GRANT UPDATE (adapter_version) ON agent_runs TO aicos_worker;

-- ------------------------------------------------------------------ call statistics
CREATE TABLE model_call_stats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  route text NOT NULL CHECK (route ~ '^[a-z0-9-]+:[A-Za-z0-9._:/-]{1,100}$'),
  ok boolean NOT NULL,
  latency_ms integer NOT NULL CHECK (latency_ms >= 0),
  cost_micros bigint NOT NULL CHECK (cost_micros >= 0),
  error text CHECK (length(error) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  CHECK (ok = (error IS NULL))
);
CREATE INDEX model_call_stats_route_idx ON model_call_stats (tenant_id, company_id, route, created_at DESC);
CREATE TRIGGER model_call_stats_immutable BEFORE UPDATE OR DELETE ON model_call_stats FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_events DROP CONSTRAINT run_events_type_check;
ALTER TABLE run_events ADD CONSTRAINT run_events_type_check CHECK (type IN ('RUN_QUEUED','RUN_STARTED','MODEL_REQUESTED','MODEL_COMPLETED','MODEL_FAILED',
  'MODEL_FALLBACK','TOOL_REQUESTED','TOOL_ALLOWED','TOOL_REJECTED','TOOL_SUCCEEDED','TOOL_FAILED','BUDGET_EXHAUSTED',
  'RUN_CANCELLED','RUN_FAILED','RUN_COMPLETED','WORKSPACE_PREPARED','SANDBOX_EXECUTED','ARTIFACT_RECORDED','PR_OPENED'));

-- ------------------------------------------------------------------ RLS: members
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['model_endpoints','model_call_stats'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($p$CREATE POLICY %I ON %I FOR ALL TO app_runtime
      USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))
      WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()))$p$,
      t || '_runtime', t);
  END LOOP;
END $$;
REVOKE ALL ON model_endpoints, model_call_stats FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT, UPDATE (base_url, credential_ref, price_per_1k_prompt_micros, price_per_1k_completion_micros) ON model_endpoints TO app_runtime;
-- Statistics are written by the worker only; members read them for observed routing.
GRANT SELECT ON model_call_stats TO app_runtime;

-- ------------------------------------------------------------------ RLS: worker (one run only)
-- Endpoints of the run's company that one of the run's recorded routes names.
CREATE POLICY model_endpoints_worker ON model_endpoints FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND EXISTS (SELECT 1 FROM agent_runs r, unnest(r.model_routes) mr
                     WHERE r.id = auth.current_run_id() AND r.company_id = model_endpoints.company_id
                       AND mr LIKE 'openai-compatible:' || model_endpoints.alias || ':%'));
-- One row per call of its own run, for one of the run's recorded routes.
CREATE POLICY model_call_stats_worker ON model_call_stats FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND EXISTS (SELECT 1 FROM agent_runs r
                          WHERE r.id = auth.current_run_id() AND r.company_id = model_call_stats.company_id
                            AND model_call_stats.route = ANY (r.model_routes)));
GRANT SELECT ON model_endpoints TO aicos_worker;
GRANT INSERT ON model_call_stats TO aicos_worker;

ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE execution_policies FORCE ROW LEVEL SECURITY;
ALTER TABLE run_events FORCE ROW LEVEL SECURITY;

-- ------------------------------------------------------------------ ADR-0033 carry-over
-- The worker closes a lapsed open merge request for a pull request of its own task. PostgreSQL
-- checks the new row of an UPDATE with a WHERE clause against the SELECT policies too, so read
-- access covers 'expired' as well; it is limited to the same narrow set of requests.
DROP POLICY approval_requests_worker_lapsed ON approval_requests;
DROP POLICY approval_requests_worker_expire ON approval_requests;
CREATE POLICY approval_requests_worker_lapsed ON approval_requests FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
         AND action = 'pull_request.merge'
         AND target->>'pullRequestId' IN (SELECT p.id::text FROM pull_requests p
                                          WHERE p.task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()))
         AND status IN ('pending','approved','expired') AND expires_at <= now());
CREATE POLICY approval_requests_worker_expire ON approval_requests FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id()
         AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id())
         AND action = 'pull_request.merge'
         AND target->>'pullRequestId' IN (SELECT p.id::text FROM pull_requests p
                                          WHERE p.task_id = (SELECT r.task_id FROM agent_runs r WHERE r.id = auth.current_run_id()))
         AND status IN ('pending','approved') AND expires_at <= now())
  WITH CHECK (tenant_id = auth.current_tenant_id() AND status = 'expired');
`.execute(db);
}
