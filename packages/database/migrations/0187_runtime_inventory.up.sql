/**
 * ADR-0204: runtime inventory of executed jobs, operator retirement of runtime components, and
 * the components each private worker host reports.
 *
 * - `runtime_retirements`: platform-level (no tenant). A deployment operator retires one
 *   component (kind + exact version string) with a reason, and may later lift it
 *   (`unretired_at`; history is kept, a component has at most one retirement in force). Written
 *   only by the migration role through the `aicos-api retire-runtime` / `unretire-runtime`
 *   commands; the API and the worker roles only read it. No tenant API writes it.
 * - `run_runtime_components`: what executed one sandboxed test run of an agent run (the sandbox
 *   image digest, test runner, container engine, container runtime and host kernel as the
 *   container engine reported them). Written once per (run, tool call, kind) by the worker for
 *   its own run (`auth.current_run_id()`), never changed; members read their tenant's rows.
 * - `worker_pools.runtime_inventory` / `worker_installations.runtime_inventory`: the components
 *   a private worker reported with its last heartbeat (`null`: never reported, shown as unknown
 *   inventory). Recorded by `auth.worker_pool_runtime_report` for the principal the bearer
 *   resolves to (an installation, or the pool for the shared token).
 *
 * Composite FKs are declared against FORCE RLS tables; relaxed for the owner inside this
 * migration's transaction only (0179).
 */
CREATE TABLE runtime_retirements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('sandbox_image','test_runner','container_engine',
                                     'container_runtime','host_kernel','browser')),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 300 AND version !~ '[[:cntrl:]]'),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 1000 AND reason !~ '[[:cntrl:]]'),
  retired_at timestamptz NOT NULL DEFAULT now(),
  retired_by text NOT NULL DEFAULT current_user,
  unretired_at timestamptz,
  unretired_by text,
  CHECK ((unretired_at IS NULL) = (unretired_by IS NULL)),
  CHECK (unretired_at IS NULL OR unretired_at >= retired_at)
);
CREATE UNIQUE INDEX runtime_retirements_in_force ON runtime_retirements (kind, version)
  WHERE unretired_at IS NULL;

-- A retirement keeps its component and reason; only lifting it changes the row, once.
CREATE FUNCTION runtime_retirement_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.id, NEW.kind, NEW.version, NEW.reason, NEW.retired_at, NEW.retired_by)
     IS DISTINCT FROM (OLD.id, OLD.kind, OLD.version, OLD.reason, OLD.retired_at, OLD.retired_by)
     OR OLD.unretired_at IS NOT NULL THEN
    RAISE EXCEPTION 'a runtime retirement is only lifted, once' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION runtime_retirement_guard() FROM PUBLIC;
CREATE TRIGGER runtime_retirements_guard BEFORE UPDATE ON runtime_retirements
  FOR EACH ROW EXECUTE FUNCTION runtime_retirement_guard();
CREATE TRIGGER runtime_retirements_no_delete BEFORE DELETE ON runtime_retirements
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE runtime_retirements ENABLE ROW LEVEL SECURITY;
ALTER TABLE runtime_retirements FORCE ROW LEVEL SECURITY;
REVOKE ALL ON runtime_retirements FROM PUBLIC, app_runtime, aicos_worker;
-- Every platform process reads what is retired; only the operator (migration role) writes.
CREATE POLICY runtime_retirements_read ON runtime_retirements FOR SELECT TO app_runtime, aicos_worker
  USING (true);
CREATE POLICY runtime_retirements_operator ON runtime_retirements FOR ALL TO aicos_owner
  USING (true) WITH CHECK (true);
GRANT SELECT ON runtime_retirements TO app_runtime, aicos_worker;

-- ------------------------------------------------------------------ run inventory
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;

CREATE TABLE run_runtime_components (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  -- The run event sequence of the tool call that executed (its TOOL_REQUESTED seq).
  seq integer NOT NULL CHECK (seq >= 0),
  executor text NOT NULL CHECK (executor IN ('platform','pool')),
  kind text NOT NULL CHECK (kind IN ('sandbox_image','test_runner','container_engine',
                                     'container_runtime','host_kernel','browser')),
  version text NOT NULL CHECK (length(version) BETWEEN 1 AND 300 AND version !~ '[[:cntrl:]]'),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  UNIQUE (tenant_id, run_id, seq, kind)
);
CREATE INDEX run_runtime_components_exposure
  ON run_runtime_components (tenant_id, company_id, kind, version, recorded_at DESC, run_id);
CREATE TRIGGER run_runtime_components_immutable BEFORE UPDATE OR DELETE ON run_runtime_components
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

ALTER TABLE run_runtime_components ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_runtime_components FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_runtime_components FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_runtime_components_runtime ON run_runtime_components FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON run_runtime_components TO app_runtime;
-- The worker records the components of its own run's executions only, in the run's company.
CREATE POLICY run_runtime_components_worker ON run_runtime_components FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND EXISTS (SELECT 1 FROM agent_runs r
                          WHERE r.id = auth.current_run_id()
                            AND r.tenant_id = run_runtime_components.tenant_id
                            AND r.company_id = run_runtime_components.company_id));
CREATE POLICY run_runtime_components_worker_read ON run_runtime_components FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
GRANT SELECT, INSERT ON run_runtime_components TO aicos_worker;

-- ------------------------------------------------------------------ private host inventory
ALTER TABLE worker_pools
  ADD COLUMN runtime_inventory jsonb CHECK (jsonb_typeof(runtime_inventory) = 'array'),
  ADD COLUMN runtime_inventory_at timestamptz,
  ADD CONSTRAINT worker_pools_inventory_dated
    CHECK ((runtime_inventory IS NULL) = (runtime_inventory_at IS NULL));
GRANT SELECT (runtime_inventory, runtime_inventory_at) ON worker_pools TO app_runtime;
ALTER TABLE worker_installations
  ADD COLUMN runtime_inventory jsonb CHECK (jsonb_typeof(runtime_inventory) = 'array'),
  ADD COLUMN runtime_inventory_at timestamptz,
  ADD CONSTRAINT worker_installations_inventory_dated
    CHECK ((runtime_inventory IS NULL) = (runtime_inventory_at IS NULL));

/*
 * The components a private worker reports with its heartbeat, for the principal its bearer
 * resolves to: its installation, or the pool when it uses the shared token. At most 16
 * components of the known kinds with bounded version strings; anything else records nothing.
 */
CREATE FUNCTION auth.worker_pool_runtime_report(p_token_sha256 text, p_components jsonb)
  RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_pool uuid; v_tenant uuid; v_inst uuid; v_rows integer;
BEGIN
  IF p_components IS NULL OR jsonb_typeof(p_components) <> 'array'
     OR jsonb_array_length(p_components) > 16
     OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_components) c
                 WHERE jsonb_typeof(c) <> 'object'
                    OR (SELECT count(*) FROM jsonb_object_keys(c)) <> 2
                    OR jsonb_typeof(c -> 'kind') IS DISTINCT FROM 'string'
                    OR jsonb_typeof(c -> 'version') IS DISTINCT FROM 'string'
                    OR c ->> 'kind' NOT IN ('sandbox_image','test_runner','container_engine',
                                           'container_runtime','host_kernel','browser')
                    OR length(c ->> 'version') NOT BETWEEN 1 AND 300
                    OR (c ->> 'version') ~ '[[:cntrl:]]') THEN
    RETURN false;
  END IF;
  SELECT r.pool_id, r.tenant_id, r.installation_id INTO v_pool, v_tenant, v_inst
    FROM public.worker_pool_principal(p_token_sha256) r;
  IF v_pool IS NULL THEN
    RETURN false;
  END IF;
  IF v_inst IS NOT NULL THEN
    PERFORM set_config('app.definer', 'pool-installations', true);
    UPDATE public.worker_installations i
       SET runtime_inventory = p_components, runtime_inventory_at = now()
     WHERE i.tenant_id = v_tenant AND i.id = v_inst AND i.status = 'active';
  ELSE
    PERFORM set_config('app.definer', 'pool-heartbeat', true);
    UPDATE public.worker_pools p
       SET runtime_inventory = p_components, runtime_inventory_at = now()
     WHERE p.id = v_pool AND p.status = 'active';
  END IF;
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  PERFORM set_config('app.definer', '', true);
  RETURN v_rows = 1;
END $$;
REVOKE ALL ON FUNCTION auth.worker_pool_runtime_report(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_pool_runtime_report(text, jsonb) TO app_runtime;
