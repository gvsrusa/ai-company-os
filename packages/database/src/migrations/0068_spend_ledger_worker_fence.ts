import { sql, type Kysely } from 'kysely';

/**
 * Fence pre-ledger workers (ADR-0081, amends ADR-0069).
 *
 * - `execution_route` on agent_runs, plan_drafts and run_dispatches: `legacy` for every existing
 *   row and for any row an older API writes (the column default), `ledger` when the current API
 *   hands the work to the spend-ledger task queue. Nobody may change it afterwards (no UPDATE
 *   grant; run_dispatches copies it from its run on insert).
 * - The run-bound worker sees a `ledger` run or planning run only when its transaction declares
 *   the spend-ledger capability (`app.spend_ledger = '1'`, set by the current worker's
 *   withRunTx). Code from before the ledger never sets it, so even a misrouted task gives it no
 *   run, no endpoint and no credential: it cannot send a request for ledger work.
 * - The original dispatch claim (called by older API processes, which start workflows on the
 *   legacy queue) now leases only legacy records; the current API uses
 *   auth.claim_pending_run_dispatches_routed, which returns each record's route.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE agent_runs ADD COLUMN execution_route text NOT NULL DEFAULT 'legacy'
  CHECK (execution_route IN ('legacy','ledger'));
ALTER TABLE plan_drafts ADD COLUMN execution_route text NOT NULL DEFAULT 'legacy'
  CHECK (execution_route IN ('legacy','ledger'));
ALTER TABLE run_dispatches ADD COLUMN execution_route text NOT NULL DEFAULT 'legacy'
  CHECK (execution_route IN ('legacy','ledger'));

-- Work that may still reach a provider outside the ledger (activation, ADR-0081).
CREATE INDEX agent_runs_legacy_open_idx ON agent_runs (tenant_id, project_id)
  WHERE execution_route = 'legacy' AND state IN ('queued','running');
CREATE INDEX plan_drafts_legacy_open_idx ON plan_drafts (tenant_id, project_id)
  WHERE execution_route = 'legacy' AND status = 'generating';

-- A dispatch record follows its run's route, whatever the inserting API sent (an older API
-- sends none: the default, legacy, stays only if the run is not visible, which the FK forbids).
CREATE FUNCTION run_dispatch_route() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_route text;
BEGIN
  SELECT r.execution_route INTO v_route
    FROM agent_runs r WHERE r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id;
  IF v_route IS NOT NULL THEN NEW.execution_route := v_route; END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_dispatch_route() FROM PUBLIC;
CREATE TRIGGER run_dispatches_route BEFORE INSERT ON run_dispatches
  FOR EACH ROW EXECUTE FUNCTION run_dispatch_route();
CREATE OR REPLACE FUNCTION run_dispatch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.run_id, NEW.workflow_id, NEW.intent_id, NEW.cause,
      NEW.created_by, NEW.created_at, NEW.execution_route)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.run_id, OLD.workflow_id,
      OLD.intent_id, OLD.cause, OLD.created_by, OLD.created_at, OLD.execution_route) THEN
    RAISE EXCEPTION 'a run dispatch keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'a % run dispatch is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ the worker fence
CREATE FUNCTION auth.worker_spend_ledger() RETURNS boolean
  LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp
AS $$ SELECT coalesce(current_setting('app.spend_ledger', true), '') = '1' $$;
REVOKE ALL ON FUNCTION auth.worker_spend_ledger() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.worker_spend_ledger() TO aicos_worker;

DROP POLICY agent_runs_worker ON agent_runs;
CREATE POLICY agent_runs_worker ON agent_runs FOR ALL TO aicos_worker
  USING (id = auth.current_run_id() AND tenant_id = auth.current_tenant_id()
         AND (execution_route = 'legacy' OR auth.worker_spend_ledger()))
  WITH CHECK (id = auth.current_run_id() AND tenant_id = auth.current_tenant_id()
              AND (execution_route = 'legacy' OR auth.worker_spend_ledger()));
DROP POLICY plan_drafts_worker_read ON plan_drafts;
CREATE POLICY plan_drafts_worker_read ON plan_drafts FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND planning_run_id = auth.current_run_id()
         AND (execution_route = 'legacy' OR auth.worker_spend_ledger()));
DROP POLICY plan_drafts_worker_update ON plan_drafts;
CREATE POLICY plan_drafts_worker_update ON plan_drafts FOR UPDATE TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND planning_run_id = auth.current_run_id()
         AND (execution_route = 'legacy' OR auth.worker_spend_ledger()))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND planning_run_id = auth.current_run_id()
              AND (execution_route = 'legacy' OR auth.worker_spend_ledger()));

-- ------------------------------------------------------------------ dispatch recovery
-- Older API processes start every recovered workflow on the legacy queue: lease them only
-- legacy records.
CREATE OR REPLACE FUNCTION auth.claim_pending_run_dispatches(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 dispatches for 10 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'run-dispatch-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.tenant_id, d.run_id FROM public.run_dispatches d
       WHERE d.state = 'pending' AND d.due_at < now() AND d.execution_route = 'legacy'
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
       ORDER BY d.due_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.run_dispatches d
       SET claim_token = v_token,
           claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.tenant_id = due.tenant_id AND d.run_id = due.run_id
    RETURNING d.tenant_id, d.run_id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;

CREATE FUNCTION auth.claim_pending_run_dispatches_routed(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, claim_token uuid, execution_route text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 dispatches for 10 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'run-dispatch-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.tenant_id, d.run_id FROM public.run_dispatches d
       WHERE d.state = 'pending' AND d.due_at < now()
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
       ORDER BY d.due_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.run_dispatches d
       SET claim_token = v_token,
           claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.tenant_id = due.tenant_id AND d.run_id = due.run_id
    RETURNING d.tenant_id, d.run_id, v_token, d.execution_route;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_pending_run_dispatches_routed(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_pending_run_dispatches_routed(integer, integer) TO app_runtime;
`.execute(db);
}
