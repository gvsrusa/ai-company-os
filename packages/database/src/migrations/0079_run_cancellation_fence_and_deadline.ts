import { sql, type Kysely } from 'kysely';

/**
 * Task-run cancellation that sticks once a workflow has started, and one absolute run deadline
 * enforced before every effect (ADR-0092; amends ADR-0065, ADR-0069, ADR-0046, ADR-0091).
 *
 * Cancellation:
 * - `agent_runs.cancel_requested_by` records who asked first. The request (`cancel_requested_at`,
 *   `cancel_requested_by`) is written once, only while the run is queued or running, and never
 *   changes again; a run whose cancellation was requested can no longer succeed.
 * - `run_cancellations` is the durable delivery of the request to the run's own workflow
 *   (`agent-run-<id>`): written in the cancelling transaction, settled `delivered` once Temporal
 *   accepted the cancel request, `run_ended` when the run ended first and `workflow_closed` when
 *   the workflow is gone. A pending record is retried (backing off) by a leased reconciler
 *   (`auth.claim_pending_run_cancellations`), so an API that stops right after the commit still
 *   delivers it.
 *
 * The effect fence (`run_effect_fence`): every effect of a task run is authorized in its own
 * committed transaction under the transaction lock `run_effect_lock(run)`: a model-call
 * reservation (trigger on `model_spend_reservations`, inside `auth.model_spend_reserve`), a pool
 * job (trigger on `pool_jobs`), and a tool effect or pull-request publication
 * (`run_effect_authorizations`, trigger). Cancellation takes the same lock before it records the
 * request, so whichever commits first decides: an effect authorized first may finish and keeps
 * its evidence and charge; a cancellation committed first refuses every later effect, fallback
 * included.
 *
 * Deadline:
 * - `agent_runs.deadline_at` = `started_at` + `limits.maxDurationSeconds`, set once when the run
 *   starts (backfilled for started runs) and never changed. The fence refuses any effect at or
 *   after it (clock time, so a call that waited for the lock is judged when it is authorized).
 * - `pool_jobs.deadline_at` is copied from the run when the job is created. A lease or a renewal
 *   never runs past it; one that would start at or after it expires the job instead
 *   (`RunDeadlinePassed`), so a late pickup does no work.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ run columns
-- The backfill and the new FK's validation read every tenant's rows as the owner, which FORCE
-- RLS would hide; relaxed for the owner inside this migration's transaction only (as in 0078).
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agent_runs
  ADD COLUMN cancel_requested_by uuid,
  ADD COLUMN deadline_at timestamptz;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_cancel_requested_by_fk
  FOREIGN KEY (tenant_id, cancel_requested_by) REFERENCES memberships (tenant_id, user_id);
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_cancel_requested_by_with_at
  CHECK (cancel_requested_by IS NULL OR cancel_requested_at IS NOT NULL);
GRANT UPDATE (cancel_requested_by) ON agent_runs TO app_runtime;

UPDATE agent_runs
   SET deadline_at = started_at + make_interval(secs => (limits->>'maxDurationSeconds')::double precision)
 WHERE started_at IS NOT NULL AND jsonb_typeof(limits->'maxDurationSeconds') = 'number';
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

CREATE FUNCTION agent_run_cancel_deadline_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.deadline_at IS NOT NULL THEN
    IF NEW.deadline_at IS DISTINCT FROM OLD.deadline_at THEN
      RAISE EXCEPTION 'a run keeps the deadline it started with' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF NEW.started_at IS NOT NULL AND jsonb_typeof(NEW.limits->'maxDurationSeconds') = 'number' THEN
    NEW.deadline_at := NEW.started_at
      + make_interval(secs => (NEW.limits->>'maxDurationSeconds')::double precision);
  ELSE
    NEW.deadline_at := NULL;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.cancel_requested_at IS NOT NULL OR NEW.cancel_requested_by IS NOT NULL THEN
      RAISE EXCEPTION 'a run is created without a cancellation request' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.cancel_requested_at IS NOT NULL
     AND (NEW.cancel_requested_at, NEW.cancel_requested_by)
         IS DISTINCT FROM (OLD.cancel_requested_at, OLD.cancel_requested_by) THEN
    RAISE EXCEPTION 'a run records its cancellation request once' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.cancel_requested_at IS NULL AND NEW.cancel_requested_at IS NOT NULL
     AND OLD.state NOT IN ('queued','running') THEN
    RAISE EXCEPTION 'a % run cannot be cancelled', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.cancel_requested_at IS NOT NULL AND NEW.state = 'succeeded' AND OLD.state <> 'succeeded' THEN
    RAISE EXCEPTION 'run_cancel_requested: a run whose cancellation was requested cannot succeed'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION agent_run_cancel_deadline_guard() FROM PUBLIC;
CREATE TRIGGER agent_runs_cancel_deadline_guard BEFORE INSERT OR UPDATE ON agent_runs
  FOR EACH ROW EXECUTE FUNCTION agent_run_cancel_deadline_guard();

-- ------------------------------------------------------------------ the effect fence
-- Serializes the authorization of a run's next effect with the cancellation of the run.
CREATE FUNCTION run_effect_lock(run uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('run_effect:' || run::text, 0));
$$;
REVOKE ALL ON FUNCTION run_effect_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION run_effect_lock(uuid) TO app_runtime, aicos_worker;

-- Runs in the authorizing transaction (the worker's own run, or auth.model_spend_reserve for the
-- current run): takes the lock, then requires a live, uncancelled run before its deadline.
-- Returns the run's deadline (null on runs that have not started).
CREATE FUNCTION run_effect_fence(p_tenant uuid, p_run uuid) RETURNS timestamptz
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
  RETURN v_deadline;
END $$;
REVOKE ALL ON FUNCTION run_effect_fence(uuid, uuid) FROM PUBLIC;
-- Called by the triggers below as the inserting role (the run-bound worker or the ledger definer).
GRANT EXECUTE ON FUNCTION run_effect_fence(uuid, uuid) TO aicos_worker, app_runtime;

-- Model calls (hosted and pool): every reservation of a task run passes the fence.
CREATE FUNCTION model_spend_run_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.agent_run_id IS NOT NULL THEN
    PERFORM public.run_effect_fence(NEW.tenant_id, NEW.agent_run_id);
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION model_spend_run_fence() FROM PUBLIC;
CREATE TRIGGER model_spend_reservations_run_fence BEFORE INSERT ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION model_spend_run_fence();

-- Pool jobs: created through the fence, and never leased past the run's deadline.
ALTER TABLE pool_jobs ADD COLUMN deadline_at timestamptz;
CREATE FUNCTION pool_job_run_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.deadline_at := public.run_effect_fence(NEW.tenant_id, NEW.run_id);
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pool_job_run_fence() FROM PUBLIC;
CREATE TRIGGER pool_jobs_run_fence BEFORE INSERT ON pool_jobs
  FOR EACH ROW EXECUTE FUNCTION pool_job_run_fence();

CREATE FUNCTION pool_job_deadline() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.deadline_at IS DISTINCT FROM OLD.deadline_at THEN
    RAISE EXCEPTION 'a pool job keeps its run''s deadline' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'leased' AND NEW.deadline_at IS NOT NULL THEN
    IF clock_timestamp() >= NEW.deadline_at THEN
      -- A pickup or renewal at or after the deadline: the work is not started or continued.
      NEW.status := 'expired';
      NEW.lease_expires_at := NULL;
      NEW.finished_at := now();
      NEW.error_type := 'RunDeadlinePassed';
      NEW.error_message := 'the run''s time limit ended before the private worker pool could do this work';
    ELSE
      NEW.lease_expires_at := least(NEW.lease_expires_at, NEW.deadline_at);
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION pool_job_deadline() FROM PUBLIC;
CREATE TRIGGER pool_jobs_deadline BEFORE UPDATE ON pool_jobs
  FOR EACH ROW EXECUTE FUNCTION pool_job_deadline();

-- Tool effects and pull-request publication: one committed authorization each.
CREATE TABLE run_effect_authorizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  seq integer NOT NULL CHECK (seq >= 0),
  kind text NOT NULL CHECK (kind IN ('tool','publication')),
  name text NOT NULL CHECK (name ~ '^[A-Za-z0-9_.:-]{1,64}$'),
  authorized_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, run_id, kind, seq),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);
CREATE FUNCTION run_effect_authorization_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.run_effect_fence(NEW.tenant_id, NEW.run_id);
  NEW.authorized_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_effect_authorization_fence() FROM PUBLIC;
CREATE TRIGGER run_effect_authorizations_fence BEFORE INSERT ON run_effect_authorizations
  FOR EACH ROW EXECUTE FUNCTION run_effect_authorization_fence();
CREATE TRIGGER run_effect_authorizations_immutable BEFORE UPDATE OR DELETE ON run_effect_authorizations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_effect_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_effect_authorizations FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_effect_authorizations FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_effect_authorizations_read ON run_effect_authorizations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
GRANT SELECT ON run_effect_authorizations TO app_runtime;
CREATE POLICY run_effect_authorizations_worker_read ON run_effect_authorizations FOR SELECT TO aicos_worker
  USING (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());
CREATE POLICY run_effect_authorizations_worker_insert ON run_effect_authorizations FOR INSERT TO aicos_worker
  WITH CHECK (tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id()
              AND company_id = (SELECT r.company_id FROM agent_runs r WHERE r.id = auth.current_run_id()));
GRANT SELECT, INSERT (tenant_id, company_id, run_id, seq, kind, name) ON run_effect_authorizations TO aicos_worker;

-- ------------------------------------------------------------------ task ownership
-- The worker returns the task (to ready, review or failed) only while the run still owns it: the
-- task's latest move into running was made for this run. The worker cannot read other
-- transitions, so a narrow definer answers for the current run only.
CREATE POLICY agent_runs_task_owner ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-task-owner'
         AND id = auth.current_run_id() AND tenant_id = auth.current_tenant_id());
CREATE POLICY task_transitions_task_owner ON task_transitions FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-task-owner'
         AND tenant_id = auth.current_tenant_id());
CREATE FUNCTION auth.current_run_owns_task() RETURNS boolean
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_task uuid; v_owner uuid; v_found boolean;
BEGIN
  PERFORM set_config('app.definer', 'run-task-owner', true);
  SELECT r.task_id INTO v_task FROM public.agent_runs r
   WHERE r.id = auth.current_run_id() AND r.tenant_id = auth.current_tenant_id();
  SELECT t.run_id INTO v_owner FROM public.task_transitions t
   WHERE t.tenant_id = auth.current_tenant_id() AND t.task_id = v_task AND t.to_state = 'running'
   ORDER BY t.created_at DESC, t.id DESC LIMIT 1;
  v_found := FOUND;
  PERFORM set_config('app.definer', '', true);
  -- A task with no recorded move into running predates run-linked transitions: the run owns it.
  RETURN v_task IS NOT NULL AND (NOT v_found OR v_owner IS NOT DISTINCT FROM auth.current_run_id());
END $$;
REVOKE ALL ON FUNCTION auth.current_run_owns_task() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.current_run_owns_task() TO aicos_worker;

-- ------------------------------------------------------------------ durable delivery
CREATE TABLE run_cancellations (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  run_id uuid NOT NULL,
  workflow_id text NOT NULL,
  requested_by uuid NOT NULL,
  requested_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','delivered','run_ended','workflow_closed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (length(last_error) <= 2000),
  -- The after-commit delivery has until then; afterwards the reconciler takes it over.
  due_at timestamptz NOT NULL DEFAULT now() + interval '15 seconds',
  claim_token uuid,
  claimed_until timestamptz,
  settled_at timestamptz,
  PRIMARY KEY (tenant_id, run_id),
  UNIQUE (run_id),
  FOREIGN KEY (tenant_id, company_id, run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, requested_by) REFERENCES memberships (tenant_id, user_id),
  CHECK (workflow_id = 'agent-run-' || run_id::text),
  CHECK ((state = 'pending') = (settled_at IS NULL))
);
CREATE INDEX run_cancellations_pending_idx ON run_cancellations (due_at) WHERE state = 'pending';

CREATE FUNCTION run_cancellation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.run_id, NEW.workflow_id, NEW.requested_by, NEW.requested_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.run_id, OLD.workflow_id, OLD.requested_by,
                       OLD.requested_at) THEN
    RAISE EXCEPTION 'a run cancellation keeps its run and requester' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'a % run cancellation is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_cancellation_guard() FROM PUBLIC;
CREATE TRIGGER run_cancellations_guard BEFORE UPDATE ON run_cancellations
  FOR EACH ROW EXECUTE FUNCTION run_cancellation_guard();
CREATE TRIGGER run_cancellations_no_delete BEFORE DELETE ON run_cancellations
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_cancellations FORCE ROW LEVEL SECURITY;
CREATE POLICY run_cancellations_read ON run_cancellations FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written with the request, by the person whose transaction requested it, matching the run.
CREATE POLICY run_cancellations_insert ON run_cancellations FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND requested_by = auth.current_user_id() AND state = 'pending'
              AND (requested_by, requested_at) = (SELECT r.cancel_requested_by, r.cancel_requested_at
                                                    FROM agent_runs r
                                                   WHERE r.tenant_id = run_cancellations.tenant_id
                                                     AND r.id = run_cancellations.run_id));
-- Settled by whoever delivered after commit, or by the tenant's service principal (reconciler).
CREATE POLICY run_cancellations_update ON run_cancellations FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()) AND state = 'pending')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON run_cancellations FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON run_cancellations TO app_runtime;
GRANT UPDATE (state, attempts, last_error, due_at, settled_at) ON run_cancellations TO app_runtime;

-- Cross-tenant lease of overdue deliveries (the run-dispatch pattern, 0051).
CREATE POLICY run_cancellations_claim_read ON run_cancellations FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-cancel-claim');
CREATE POLICY run_cancellations_claim ON run_cancellations FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'run-cancel-claim' AND state = 'pending')
  WITH CHECK (current_setting('app.definer', true) = 'run-cancel-claim' AND state = 'pending');

CREATE FUNCTION auth.claim_pending_run_cancellations(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, run_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 cancellations for 10 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'run-cancel-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT c.tenant_id, c.run_id FROM public.run_cancellations c
       WHERE c.state = 'pending' AND c.due_at < now()
         AND (c.claimed_until IS NULL OR c.claimed_until < now())
       ORDER BY c.due_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.run_cancellations c
       SET claim_token = v_token,
           claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE c.tenant_id = due.tenant_id AND c.run_id = due.run_id
    RETURNING c.tenant_id, c.run_id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_pending_run_cancellations(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_pending_run_cancellations(integer, integer) TO app_runtime;
`.execute(db);
}
