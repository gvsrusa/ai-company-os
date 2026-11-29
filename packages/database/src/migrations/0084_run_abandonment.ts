import { sql, type Kysely } from 'kysely';

/**
 * An owner closes a fenced task run whose outcome cannot be known (ADR-0097; amends ADR-0093).
 *
 * ADR-0093 records `unknown` when the execution service is unreachable or has no history of the
 * run's workflow, and leaves the run open. An owner may close such a run once its cancellation
 * fence is committed (ADR-0092), so nothing new can start:
 *
 * - `run_outcome_checks.revision` counts every change of what was observed (state, status,
 *   detail, checks, times); a claim alone does not change it. The owner's confirmation names the
 *   revision it saw, and the closing transaction requires it unchanged. A new state `abandoned`
 *   is final, like `recovered`; `workflow_status` keeps the unknown remote observation
 *   (`NOT_FOUND`/`UNREACHABLE`), separate from the local decision.
 * - `run_abandonments` is the local decision: who closed the run, why, the observation and
 *   cancellation it was bound to, and the calls left unsettled (still counted in full). One per
 *   run, immutable. Members read it; only an owner inserts it, for a run that has ended in the
 *   same transaction, whose cancellation was requested at the recorded time and whose check is
 *   still `unknown` at the confirmed revision.
 * - An owner may move that one check from `unknown` to `abandoned` once the decision exists.
 * - `auth.model_spend_close_abandoned_run` also accepts the owner who recorded the decision for
 *   that run, so every hold still held becomes ambiguous (counted in full) in the same
 *   transaction, exactly as for the reconciler.
 *
 * Existing rows: every check starts at revision 1; nothing is abandoned.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ observation revision
ALTER TABLE run_outcome_checks ADD COLUMN revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1);
ALTER TABLE run_outcome_checks DROP CONSTRAINT run_outcome_checks_state_check;
ALTER TABLE run_outcome_checks ADD CONSTRAINT run_outcome_checks_state_check
  CHECK (state IN ('watching','unknown','recovered','closed','abandoned'));

CREATE OR REPLACE FUNCTION run_outcome_check_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.task_id, NEW.run_id, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.task_id, OLD.run_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a run outcome check keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'recovered' AND NEW.state <> 'recovered' THEN
    RAISE EXCEPTION 'a recovered run outcome is final' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state = 'abandoned' AND NEW.state <> 'abandoned' THEN
    RAISE EXCEPTION 'an abandoned run outcome is final' USING ERRCODE = 'check_violation';
  END IF;
  -- The revision is the database's: it moves with every change of what was observed.
  IF (NEW.state, NEW.workflow_status, NEW.detail, NEW.checks, NEW.first_checked_at,
      NEW.last_checked_at, NEW.next_check_at, NEW.recovered_at)
     IS DISTINCT FROM (OLD.state, OLD.workflow_status, OLD.detail, OLD.checks, OLD.first_checked_at,
      OLD.last_checked_at, OLD.next_check_at, OLD.recovered_at) THEN
    NEW.revision := OLD.revision + 1;
  ELSE
    NEW.revision := OLD.revision;
  END IF;
  RETURN NEW;
END $$;

-- ------------------------------------------------------------------ the local decision
CREATE TABLE run_abandonments (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  run_id uuid NOT NULL,
  decided_by uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
  check_revision integer NOT NULL CHECK (check_revision >= 1),
  workflow_status text NOT NULL CHECK (workflow_status IN ('NOT_FOUND','UNREACHABLE')),
  last_checked_at timestamptz,
  cancel_requested_at timestamptz NOT NULL,
  unsettled_calls integer NOT NULL CHECK (unsettled_calls >= 0),
  unsettled_micros bigint NOT NULL CHECK (unsettled_micros >= 0),
  decided_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, run_id),
  UNIQUE (run_id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id)
    REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, run_id) REFERENCES run_outcome_checks (tenant_id, run_id),
  FOREIGN KEY (tenant_id, decided_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE TRIGGER run_abandonments_immutable BEFORE UPDATE OR DELETE ON run_abandonments
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_abandonments ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_abandonments FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_abandonments FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_abandonments_read ON run_abandonments FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Only an owner, as themself, for a run that ended in this transaction after its cancellation
-- fence committed, bound to the still-unknown observation it confirmed.
CREATE POLICY run_abandonments_insert ON run_abandonments FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'owner'
              AND decided_by = auth.current_user_id()
              AND EXISTS (SELECT 1 FROM agent_runs r
                           WHERE r.tenant_id = run_abandonments.tenant_id
                             AND r.id = run_abandonments.run_id
                             AND r.state NOT IN ('queued','running')
                             AND r.cancel_requested_at = run_abandonments.cancel_requested_at)
              AND EXISTS (SELECT 1 FROM run_outcome_checks c
                           WHERE c.tenant_id = run_abandonments.tenant_id
                             AND c.run_id = run_abandonments.run_id
                             AND c.state = 'unknown'
                             AND c.revision = run_abandonments.check_revision
                             AND c.workflow_status = run_abandonments.workflow_status));
GRANT SELECT, INSERT ON run_abandonments TO app_runtime;
-- The ledger's definer reads the decision to let its owner close the run's holds.
CREATE POLICY run_abandonments_model_spend ON run_abandonments FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'model-spend'
         AND tenant_id = auth.current_tenant_id() AND run_id = auth.current_run_id());

-- The owner who recorded the decision closes that one unknown check.
CREATE POLICY run_outcome_checks_owner_abandon ON run_outcome_checks FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'owner'
         AND state = 'unknown')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'owner'
              AND state = 'abandoned'
              AND EXISTS (SELECT 1 FROM run_abandonments a
                           WHERE a.tenant_id = run_outcome_checks.tenant_id
                             AND a.run_id = run_outcome_checks.run_id
                             AND a.decided_by = auth.current_user_id()));

-- ------------------------------------------------------------------ unsettled calls
CREATE OR REPLACE FUNCTION auth.model_spend_close_abandoned_run(p_run uuid, p_note text)
  RETURNS TABLE (closed integer, unsettled integer, unsettled_micros bigint)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text := coalesce(current_setting('app.run_id', true), ''); v_state text; n integer;
        v_role text; v_decided boolean;
BEGIN
  v_role := coalesce(auth.membership_role(auth.current_tenant_id()), '');
  IF auth.current_tenant_id() IS NULL OR v_role NOT IN ('service','owner') THEN
    RAISE EXCEPTION 'the tenant service principal is required' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF p_run IS NULL THEN
    RAISE EXCEPTION 'a run is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.run_id', p_run::text, true);
  PERFORM set_config('app.definer', 'model-spend', true);
  IF v_role = 'owner' THEN
    -- An owner only for the run they themself closed with an unknown outcome (ADR-0097).
    SELECT EXISTS (SELECT 1 FROM public.run_abandonments a
                    WHERE a.tenant_id = auth.current_tenant_id() AND a.run_id = auth.current_run_id()
                      AND a.decided_by = auth.current_user_id()) INTO v_decided;
    IF NOT v_decided THEN
      PERFORM set_config('app.run_id', v_prev, true);
      PERFORM set_config('app.definer', '', true);
      RAISE EXCEPTION 'the tenant service principal is required' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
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
`.execute(db);
}
