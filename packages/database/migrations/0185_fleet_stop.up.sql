/**
 * ADR-0202: a deployment-wide stop that only the platform operator can issue or lift.
 *
 * - `platform_stop_decisions`: append-only stop/resume decisions for the whole deployment, with a
 *   reason and the operator's name. Not tenant data: no tenant role can read or write the table.
 *   Written only through `ops.fleet_stop()` / `ops.fleet_resume()`, executable by the migration
 *   owner (the operator's credential), never by `app_runtime` or `aicos_worker`.
 * - `platform_stop_state()` tells any caller whether the fleet is stopped (no reason text, which
 *   may name an incident) and `platform_stop_fence()` refuses with `fleet_stopped`. Run admission
 *   and `run_effect_fence()` call it, so a stop blocks new runs and the next effect of every
 *   running one in every tenant. Reads, reconciliation and alerts continue.
 * - Serialization: the decision takes an exclusive advisory lock that every fence call takes in
 *   shared mode, so an effect either commits before the stop or waits and is refused.
 */
CREATE TABLE platform_stop_decisions (
  generation integer PRIMARY KEY CHECK (generation > 0),
  stopped boolean NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  operator text NOT NULL CHECK (length(btrim(operator)) BETWEEN 1 AND 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER platform_stop_decisions_immutable BEFORE UPDATE OR DELETE ON platform_stop_decisions
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
REVOKE ALL ON platform_stop_decisions FROM PUBLIC, app_runtime, aicos_worker;

CREATE SCHEMA IF NOT EXISTS ops;
REVOKE ALL ON SCHEMA ops FROM PUBLIC;

CREATE FUNCTION ops.fleet_decide(p_stopped boolean, p_reason text, p_operator text)
  RETURNS integer LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_latest record; v_next integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('aicos-fleet-stop', 0));
  SELECT d.generation, d.stopped INTO v_latest FROM public.platform_stop_decisions d
   ORDER BY d.generation DESC LIMIT 1;
  IF coalesce(v_latest.stopped, false) = p_stopped THEN
    RAISE EXCEPTION 'fleet_unchanged: the fleet is already %', CASE WHEN p_stopped THEN 'stopped' ELSE 'running' END
      USING ERRCODE = 'check_violation';
  END IF;
  v_next := coalesce(v_latest.generation, 0) + 1;
  INSERT INTO public.platform_stop_decisions (generation, stopped, reason, operator)
  VALUES (v_next, p_stopped, p_reason, p_operator);
  RETURN v_next;
END $$;
CREATE FUNCTION ops.fleet_stop(p_reason text, p_operator text) RETURNS integer
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT ops.fleet_decide(true, p_reason, p_operator) $$;
CREATE FUNCTION ops.fleet_resume(p_reason text, p_operator text) RETURNS integer
  LANGUAGE sql VOLATILE SET search_path = pg_catalog, pg_temp
  AS $$ SELECT ops.fleet_decide(false, p_reason, p_operator) $$;
REVOKE ALL ON FUNCTION ops.fleet_decide(boolean, text, text), ops.fleet_stop(text, text),
  ops.fleet_resume(text, text) FROM PUBLIC;

-- Whether the fleet is stopped and since when (no reason text). Any caller.
CREATE FUNCTION platform_stop_state(OUT stopped boolean, OUT since timestamptz, OUT generation integer)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  SELECT d.stopped, d.created_at, d.generation INTO stopped, since, generation
    FROM public.platform_stop_decisions d ORDER BY d.generation DESC LIMIT 1;
  stopped := coalesce(stopped, false);
  generation := coalesce(generation, 0);
END $$;
REVOKE ALL ON FUNCTION platform_stop_state() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_stop_state() TO app_runtime, aicos_worker;

CREATE FUNCTION platform_stop_fence() RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_stopped boolean; v_since timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('aicos-fleet-stop', 0));
  SELECT d.stopped, d.created_at INTO v_stopped, v_since FROM public.platform_stop_decisions d
   ORDER BY d.generation DESC LIMIT 1;
  IF v_stopped THEN
    RAISE EXCEPTION 'run_effect_refused: fleet_stopped: the platform operator stopped all agent work at %; no further effect is authorized', v_since
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION platform_stop_fence() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform_stop_fence() TO aicos_worker, app_runtime;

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
  RETURN v_deadline;
END $$;
