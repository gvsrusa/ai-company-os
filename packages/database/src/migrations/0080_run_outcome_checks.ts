import { sql, type Kysely } from 'kysely';

/**
 * Recovering task runs whose dispatched workflow ended without recording an outcome (ADR-0093).
 *
 * A run is handed to its deterministic workflow `agent-run-<id>` (ADR-0065) and the worker
 * normally writes the terminal run event. When Temporal ends the workflow first (execution
 * timeout, termination), the hand-off is settled but the run and its task stay live forever.
 *
 * - `run_outcome_checks`: one row per run that the outcome reconciler has looked at: the last
 *   observation of the workflow (`RUNNING`, an ended status, `NOT_FOUND`, `UNREACHABLE`), how
 *   many checks were made, when the next is due, and the reconciler's lease. `watching` (the
 *   workflow is running), `unknown` (the execution service was unreachable or has no history),
 *   `recovered` (the reconciler recorded the failure) and `closed` (the run ended by itself).
 *   Members read; only the tenant's service principal writes, under RLS. Scope never changes
 *   (guard trigger); rows are never deleted.
 * - `auth.claim_overdue_run_outcomes`: leases live runs whose dispatch started at least
 *   `p_first_check_seconds` ago and whose next check is due (ids only, safe in every API process).
 * - `auth.model_spend_close_abandoned_run`: for a run that has already ended, every hold still
 *   `held` may have been sent; it becomes `ambiguous` (its full amount stays counted), exactly as
 *   the worker's own end-of-run close does. Service principal only.
 * - One terminal event per run: a second RUN_COMPLETED/RUN_FAILED/RUN_CANCELLED/BUDGET_EXHAUSTED
 *   for the same run is refused (trigger, serialised per run). Existing rows are not touched; the
 *   dev and production data hold at most one per run.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE run_outcome_checks (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'watching' CHECK (state IN ('watching','unknown','recovered','closed')),
  workflow_status text CHECK (workflow_status ~ '^[A-Z_]{1,40}$'),
  detail text CHECK (length(detail) <= 2000),
  checks integer NOT NULL DEFAULT 0 CHECK (checks >= 0),
  first_checked_at timestamptz,
  last_checked_at timestamptz,
  next_check_at timestamptz NOT NULL DEFAULT now(),
  recovered_at timestamptz,
  claim_token uuid,
  claimed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  UNIQUE (run_id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  CHECK ((state = 'recovered') = (recovered_at IS NOT NULL))
);
CREATE INDEX run_outcome_checks_due_idx ON run_outcome_checks (next_check_at)
  WHERE state IN ('watching','unknown');

CREATE FUNCTION run_outcome_check_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.run_id, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.run_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a run outcome check keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'recovered' AND NEW.state <> 'recovered' THEN
    RAISE EXCEPTION 'a recovered run outcome is final' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER run_outcome_checks_guard BEFORE UPDATE ON run_outcome_checks
  FOR EACH ROW EXECUTE FUNCTION run_outcome_check_guard();
CREATE TRIGGER run_outcome_checks_no_delete BEFORE DELETE ON run_outcome_checks
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_outcome_checks ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_outcome_checks FORCE ROW LEVEL SECURITY;
CREATE POLICY run_outcome_checks_read ON run_outcome_checks FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written only by the tenant's service principal (the reconciler, withServiceTx).
CREATE POLICY run_outcome_checks_insert ON run_outcome_checks FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');
CREATE POLICY run_outcome_checks_update ON run_outcome_checks FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service');
REVOKE ALL ON run_outcome_checks FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON run_outcome_checks TO app_runtime;
GRANT UPDATE (state, workflow_status, detail, checks, first_checked_at, last_checked_at,
              next_check_at, recovered_at) ON run_outcome_checks TO app_runtime;

-- ------------------------------------------------------------------ cross-tenant lease
CREATE POLICY agent_runs_outcome_claim ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-outcome-claim');
CREATE POLICY run_dispatches_outcome_claim ON run_dispatches FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-outcome-claim');
CREATE POLICY run_outcome_checks_claim_read ON run_outcome_checks FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-outcome-claim');
CREATE POLICY run_outcome_checks_claim_insert ON run_outcome_checks FOR INSERT TO aicos_owner
  WITH CHECK (current_setting('app.definer', true) = 'run-outcome-claim');
CREATE POLICY run_outcome_checks_claim ON run_outcome_checks FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-outcome-claim' AND state IN ('watching','unknown'))
  WITH CHECK (current_setting('app.definer', true) = 'run-outcome-claim' AND state IN ('watching','unknown'));

-- Live runs whose hand-off was confirmed (dispatch started) at least p_first_check_seconds ago,
-- not yet checked or due again, and not leased by another reconciler.
CREATE FUNCTION auth.claim_overdue_run_outcomes(
  p_limit integer, p_lease_seconds integer, p_first_check_seconds integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 OR p_first_check_seconds IS NULL
     OR p_first_check_seconds NOT BETWEEN 0 AND 86400 THEN
    RAISE EXCEPTION 'claim 1 to 100 runs for 10 to 3600 seconds, first checked within a day'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'run-outcome-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT r.tenant_id, r.company_id, r.task_id, r.id AS run_id
        FROM public.agent_runs r
        JOIN public.run_dispatches d ON d.run_id = r.id AND d.tenant_id = r.tenant_id
        LEFT JOIN public.run_outcome_checks c ON c.run_id = r.id AND c.tenant_id = r.tenant_id
       WHERE r.state IN ('queued','running')
         AND d.state = 'started'
         AND d.settled_at < now() - make_interval(secs => p_first_check_seconds)
         AND (c.run_id IS NULL
              OR (c.state IN ('watching','unknown') AND c.next_check_at <= now()
                  AND (c.claimed_until IS NULL OR c.claimed_until < now())))
       ORDER BY coalesce(c.next_check_at, d.settled_at)
       LIMIT p_limit
    ), claimed AS (
      INSERT INTO public.run_outcome_checks AS c
             (tenant_id, company_id, task_id, run_id, claim_token, claimed_until)
      SELECT due.tenant_id, due.company_id, due.task_id, due.run_id, v_token,
             now() + make_interval(secs => p_lease_seconds)
        FROM due
      ON CONFLICT ON CONSTRAINT run_outcome_checks_pkey DO UPDATE
         SET claim_token = EXCLUDED.claim_token, claimed_until = EXCLUDED.claimed_until
       WHERE c.state IN ('watching','unknown') AND c.next_check_at <= now()
         AND (c.claimed_until IS NULL OR c.claimed_until < now())
      RETURNING c.tenant_id, c.run_id
    )
    SELECT claimed.tenant_id, claimed.run_id, v_token FROM claimed;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_overdue_run_outcomes(integer, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_overdue_run_outcomes(integer, integer, integer) TO app_runtime;

-- ------------------------------------------------------------------ unsettled calls
-- For a run that already ended without its worker closing its holds: every hold still held may
-- have been sent, so it becomes ambiguous (counted in full until reconciled, ADR-0083).
CREATE FUNCTION auth.model_spend_close_abandoned_run(p_run uuid, p_note text)
  RETURNS TABLE (closed integer, unsettled integer, unsettled_micros bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.run_id', true), ''); v_state text; n integer;
BEGIN
  IF auth.current_tenant_id() IS NULL
     OR coalesce(auth.membership_role(auth.current_tenant_id()), '') <> 'service' THEN
    RAISE EXCEPTION 'the tenant service principal is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_run IS NULL THEN
    RAISE EXCEPTION 'a run is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.run_id', p_run::text, true);
  PERFORM set_config('app.definer', 'model-spend', true);
  SELECT r.state INTO v_state FROM public.agent_runs r
   WHERE r.id = auth.current_run_id() AND r.tenant_id = auth.current_tenant_id();
  IF v_state IS NULL OR v_state IN ('queued','running') THEN
    PERFORM set_config('app.run_id', v_prev, true);
    PERFORM set_config('app.definer', '', true);
    RAISE EXCEPTION 'only an ended run of this tenant can be closed' USING ERRCODE = 'check_violation';
  END IF;
  UPDATE public.model_spend_reservations x
     SET state = 'ambiguous', resolved_at = now(), note = left(p_note, 500)
   WHERE x.tenant_id = auth.current_tenant_id() AND x.run_id = auth.current_run_id()
     AND x.state = 'held';
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN QUERY
    SELECT n, count(*)::integer, coalesce(sum(x.reserved_micros), 0)::bigint
      FROM public.model_spend_reservations x
     WHERE x.tenant_id = auth.current_tenant_id() AND x.run_id = auth.current_run_id()
       AND x.state = 'ambiguous';
  PERFORM set_config('app.run_id', v_prev, true);
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.model_spend_close_abandoned_run(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.model_spend_close_abandoned_run(uuid, text) TO app_runtime;

-- ------------------------------------------------------------------ one terminal event per run
CREATE FUNCTION run_events_one_terminal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.type IN ('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED') THEN
    PERFORM pg_advisory_xact_lock(hashtextextended('run-terminal:' || NEW.run_id::text, 0));
    IF EXISTS (SELECT 1 FROM public.run_events e
                WHERE e.tenant_id = NEW.tenant_id AND e.run_id = NEW.run_id
                  AND e.type IN ('RUN_COMPLETED','RUN_FAILED','RUN_CANCELLED','BUDGET_EXHAUSTED')) THEN
      RAISE EXCEPTION 'run % already has a terminal event', NEW.run_id USING ERRCODE = 'unique_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER run_events_one_terminal BEFORE INSERT ON run_events
  FOR EACH ROW EXECUTE FUNCTION run_events_one_terminal();
`.execute(db);
}
