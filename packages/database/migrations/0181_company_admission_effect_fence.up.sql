/**
 * ADR-0198: a company pause (ADR-0194) also stops work already running at its next effect.
 *
 * `run_effect_fence` is the one gate every model spend reservation, pool job, tool authorization
 * and publication of a task run passes, for hosted and private execution. It now also refuses
 * with `run_effect_refused: company_paused: …` while the run's company is paused. The check takes
 * FOR SHARE on the company row, the lock the decision guard takes FOR NO KEY UPDATE, so an effect
 * authorized concurrently with a pause either commits first or waits and is refused. Effects
 * authorized before the pause keep their receipts; reads and reconciliation are not fenced.
 *
 * The worker cannot read companies or admission decisions, so a narrow definer answers for the
 * fenced run only (the 0079 pattern: owner policies keyed on `app.definer`).
 */
CREATE POLICY agent_runs_company_admission ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'company-admission'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY companies_company_admission ON companies FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'company-admission'
         AND tenant_id = auth.current_tenant_id());
CREATE POLICY company_admission_decisions_definer ON company_admission_decisions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'company-admission'
         AND tenant_id = auth.current_tenant_id());

CREATE FUNCTION company_admission_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_company uuid; v_paused boolean; v_reason text; v_prev text;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'company-admission', true);
  SELECT r.company_id INTO v_company FROM public.agent_runs r
   WHERE r.tenant_id = p_tenant AND r.id = p_run;
  PERFORM 1 FROM public.companies c WHERE c.tenant_id = p_tenant AND c.id = v_company FOR SHARE;
  SELECT d.paused, d.reason INTO v_paused, v_reason FROM public.company_admission_decisions d
   WHERE d.tenant_id = p_tenant AND d.company_id = v_company ORDER BY d.generation DESC LIMIT 1;
  -- Restore the caller's definer context (the spend ledger calls the fence as its own definer).
  PERFORM set_config('app.definer', v_prev, true);
  IF v_paused THEN
    RAISE EXCEPTION 'run_effect_refused: company_paused: new work is paused for this company (%); no further effect is authorized', v_reason
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION company_admission_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION company_admission_fence(uuid, uuid) TO aicos_worker, app_runtime;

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
  PERFORM public.company_admission_fence(p_tenant, p_run);
  RETURN v_deadline;
END $$;
