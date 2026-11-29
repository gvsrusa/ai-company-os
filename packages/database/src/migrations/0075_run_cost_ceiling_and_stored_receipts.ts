import { sql, type Kysely } from 'kysely';

/**
 * The run's frozen cost ceiling binds every paid call, and stored completion receipts per model
 * endpoint (ADR-0088, amends ADR-0069 and ADR-0083).
 *
 * - `auth.model_spend_reserve` (same signature and grants) now admits a paid call only when the
 *   run's own settled + held (ambiguous included) + this call's upper bound fits the run's
 *   `limits.maxCostMicros`, on every project, not only on a project with a binding monthly
 *   limit. The run is counted across UTC months (all its reservations); the call is still
 *   charged to its own authorization month. Wherever a budget binds the call (the run's, or the
 *   project's) a paid route without an enforceable bound (`unbounded`), a paid private-pool route
 *   (`pool_paid_capped`, a pool job may run more than once) and a route whose tariff once
 *   exceeded its bound (`tariff_disabled`) are refused; the result names what binds
 *   (`binding`: `run` or `project`). Free calls are admitted as before. Runs recorded before
 *   0015 have no maxCostMicros and keep the old rule.
 * - Reservations of one run are serialized by a transaction-scoped advisory lock on the run id,
 *   taken before the month head, so two attempts of the same run in different UTC months (a
 *   rollover) cannot both pass the run check. Lock order: run, then month head, then
 *   reservations; no other ledger function takes the run lock, so there is no cycle.
 * - `model_endpoints.store_completions`: opt-in (default false, every existing row false) to send
 *   `store: true`, asking the provider to retain the prompt and the completion so the usage
 *   record can be read back by response id. A change is a new endpoint version (the existing
 *   versioned-row trigger). Only an active owner or admin may turn it on or change it, enforced
 *   here as well as by the API.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE model_endpoints ADD COLUMN store_completions boolean NOT NULL DEFAULT false;
GRANT UPDATE (store_completions) ON model_endpoints TO app_runtime;

CREATE FUNCTION model_endpoint_store_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.store_completions)
     OR (TG_OP = 'UPDATE' AND NEW.store_completions IS DISTINCT FROM OLD.store_completions) THEN
    IF coalesce(auth.membership_role(auth.current_tenant_id()), '') NOT IN ('owner','admin') THEN
      RAISE EXCEPTION 'only an owner or admin may change stored completion receipts'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_endpoint_store_guard() FROM PUBLIC;
CREATE TRIGGER model_endpoints_store_guard BEFORE INSERT OR UPDATE ON model_endpoints
  FOR EACH ROW EXECUTE FUNCTION model_endpoint_store_guard();

/*
 * Authorizes one physical provider call for the current run (ADR-0069, ADR-0088). Outcomes:
 *   reserved            the hold is recorded (committed by the caller before any network I/O)
 *   existing            this attempt key was already authorized; never resend under it
 *   limit_exceeded      settled + held + reservation would pass the binding project limit
 *   run_budget_exceeded the run's own settled + held + reservation would pass its maxCostMicros
 *   unbounded           a paid route without a provider-enforced bound where a budget binds
 *   pool_paid_capped    a paid private-pool route where a budget binds
 *   tariff_disabled     this route and tariff once exceeded its bound; refused where a budget binds
 *   no_run              no generating draft / run is in scope
 */
CREATE OR REPLACE FUNCTION auth.model_spend_reserve(
  p_key text, p_step text, p_attempt integer, p_route text, p_endpoint_version integer,
  p_prompt_rate bigint, p_completion_rate bigint, p_prompt_bound bigint, p_output_bound bigint,
  p_digest text, p_pool boolean)
  RETURNS jsonb
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_run uuid := auth.current_run_id();
  v_tenant uuid := auth.current_tenant_id();
  v_kind text; v_company uuid; v_project uuid; v_agent_run uuid; v_draft uuid; v_limits jsonb;
  v_month date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  v_key text; v_row public.model_spend_reservations; v_head public.project_spend_months;
  v_paid boolean; v_bounded boolean; v_amount bigint; v_limit bigint; v_run_max numeric; v_run_used numeric;
  v_binding text; v_out jsonb;
BEGIN
  IF v_run IS NULL OR v_tenant IS NULL THEN RETURN jsonb_build_object('outcome', 'no_run'); END IF;
  IF p_key IS NULL OR p_key !~ '^[a-z0-9][a-z0-9:._-]{0,120}$' OR p_step IS NULL OR length(p_step) NOT BETWEEN 1 AND 60
     OR p_attempt IS NULL OR p_attempt < 1 OR p_route IS NULL OR length(p_route) NOT BETWEEN 1 AND 200
     OR p_prompt_rate IS NULL OR p_prompt_rate < 0 OR p_completion_rate IS NULL OR p_completion_rate < 0
     OR (p_prompt_bound IS NULL) <> (p_output_bound IS NULL) OR p_prompt_bound < 0 OR p_output_bound < 0
     OR p_pool IS NULL THEN
    RAISE EXCEPTION 'invalid model spend reservation' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  -- One reservation of this run at a time, whatever UTC month it falls in (taken first).
  PERFORM pg_advisory_xact_lock(hashtextextended('model-spend-run:' || v_run::text, 0));
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT 'task_run', r.company_id, r.project_id, r.id, NULL::uuid, r.limits
    INTO v_kind, v_company, v_project, v_agent_run, v_draft, v_limits
    FROM public.agent_runs r WHERE r.id = v_run AND r.tenant_id = v_tenant AND r.state IN ('queued','running');
  IF v_kind IS NULL THEN
    SELECT 'planning_run', d.company_id, d.project_id, NULL::uuid, d.id, d.limits
      INTO v_kind, v_company, v_project, v_agent_run, v_draft, v_limits
      FROM public.plan_drafts d
     WHERE d.planning_run_id = v_run AND d.tenant_id = v_tenant AND d.status = 'generating';
  END IF;
  IF v_kind IS NULL THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'no_run');
  END IF;
  v_key := v_run::text || ':' || p_key;
  SELECT * INTO v_row FROM public.model_spend_reservations x
   WHERE x.tenant_id = v_tenant AND x.attempt_key = v_key;
  IF FOUND THEN
    PERFORM set_config('app.definer', '', true);
    RETURN jsonb_build_object('outcome', 'existing', 'key', p_key, 'state', v_row.state,
      'month', to_char(v_row.month, 'YYYY-MM'), 'reservedMicros', v_row.reserved_micros);
  END IF;

  v_paid := p_prompt_rate > 0 OR p_completion_rate > 0;
  v_bounded := p_prompt_bound IS NOT NULL;
  v_amount := CASE WHEN v_paid AND v_bounded
    THEN ceil((p_prompt_bound::numeric * p_prompt_rate + p_output_bound::numeric * p_completion_rate) / 1000)::bigint
    ELSE 0 END;
  IF jsonb_typeof(v_limits->'maxCostMicros') = 'number' THEN
    v_run_max := (v_limits->>'maxCostMicros')::numeric;
  END IF;
  v_head := auth.model_spend_lock_month(v_company, v_project, v_month);
  -- (After the month lock: the lock order is always run, month head, then reservations.)
  -- A later attempt of the same step means an earlier hold of it may have been sent: it keeps
  -- its full amount, now ambiguous.
  UPDATE public.model_spend_reservations x
     SET state = 'ambiguous', resolved_at = now(),
         note = 'a later attempt of the same step was authorized; this call may have been sent'
   WHERE x.tenant_id = v_tenant AND x.run_id = v_run AND x.step = p_step AND x.attempt < p_attempt
     AND x.state = 'held';
  SELECT l.limit_micros INTO v_limit FROM public.project_spend_limits l
   WHERE l.tenant_id = v_tenant AND l.project_id = v_project AND l.effective_month <= v_month;
  v_out := jsonb_build_object('month', to_char(v_month, 'YYYY-MM'), 'limitMicros', v_limit,
    'settledMicros', v_head.settled_micros, 'heldMicros', v_head.held_micros, 'reservedMicros', v_amount);
  IF v_paid AND (v_limit IS NOT NULL OR v_run_max IS NOT NULL) THEN
    v_binding := CASE WHEN v_limit IS NOT NULL THEN 'project' ELSE 'run' END;
    IF p_pool THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'pool_paid_capped', 'binding', v_binding);
    END IF;
    IF NOT v_bounded THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'unbounded', 'binding', v_binding);
    END IF;
    IF EXISTS (SELECT 1 FROM public.model_spend_reservations x
                WHERE x.tenant_id = v_tenant AND x.company_id = v_company AND x.exceeded_bound
                  AND x.route = p_route AND x.endpoint_version IS NOT DISTINCT FROM p_endpoint_version
                  AND x.prompt_per_1k_micros = p_prompt_rate AND x.completion_per_1k_micros = p_completion_rate) THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'tariff_disabled', 'binding', v_binding);
    END IF;
    IF v_limit IS NOT NULL AND v_head.settled_micros::numeric + v_head.held_micros + v_amount > v_limit THEN
      PERFORM set_config('app.definer', '', true);
      RETURN v_out || jsonb_build_object('outcome', 'limit_exceeded', 'binding', 'project');
    END IF;
    IF v_run_max IS NOT NULL THEN
      -- Every reservation of this run, of every UTC month: settled at its charge, held and
      -- ambiguous at their full hold, released at nothing.
      SELECT coalesce(sum(CASE WHEN x.state = 'settled' THEN x.settled_micros
                               WHEN x.state IN ('held','ambiguous') THEN x.reserved_micros ELSE 0 END), 0)
        INTO v_run_used FROM public.model_spend_reservations x
       WHERE x.tenant_id = v_tenant AND x.run_id = v_run;
      v_out := v_out || jsonb_build_object('runUsedMicros', v_run_used, 'runMaxMicros', v_run_max);
      IF v_run_used + v_amount > v_run_max THEN
        PERFORM set_config('app.definer', '', true);
        RETURN v_out || jsonb_build_object('outcome', 'run_budget_exceeded', 'binding', 'run');
      END IF;
    END IF;
  END IF;
  INSERT INTO public.model_spend_reservations (tenant_id, company_id, project_id, month, run_kind, run_id,
      agent_run_id, plan_draft_id, attempt_key, step, attempt, route, endpoint_version,
      prompt_per_1k_micros, completion_per_1k_micros, prompt_token_bound, output_token_bound,
      request_digest, private_pool, reserved_micros)
    VALUES (v_tenant, v_company, v_project, v_month, v_kind, v_run, v_agent_run, v_draft, v_key, p_step,
      p_attempt, p_route, p_endpoint_version, p_prompt_rate, p_completion_rate, p_prompt_bound,
      p_output_bound, p_digest, p_pool, v_amount);
  UPDATE public.project_spend_months m
     SET held_micros = m.held_micros + v_amount, calls = m.calls + 1
   WHERE m.tenant_id = v_tenant AND m.project_id = v_project AND m.month = v_month;
  PERFORM set_config('app.definer', '', true);
  RETURN v_out || jsonb_build_object('outcome', 'reserved', 'key', p_key, 'state', 'held');
END $$;
`.execute(db);
}
