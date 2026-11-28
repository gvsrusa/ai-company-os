import { sql, type Kysely } from 'kysely';

/**
 * Planning spend, stranded plans and launching an applied plan (ADR-0062).
 *
 * - `plan_drafts.usage_measured`: whether the planning run's usage is known. The worker sets it
 *   when it finishes the draft (true only when every model call it made reported usage); the API
 *   sets it when a draft fails before any model call could have been made. Historical rows are
 *   unknown (false): migration 0046 defaulted usage to zero whether or not a call was measured.
 * - `plan_drafts.dispatch_deadline`: set once, when the draft is handed to the worker
 *   (draft > generating). A draft still generating after it is stranded; the API's leased
 *   reconciler (auth.claim_stranded_plan_drafts, as the tenant's service principal) looks up the
 *   deterministic workflow and fails the draft only when the workflow is confirmed missing or
 *   ended, and only while the draft is still generating. Its lease never makes a new version.
 * - `plan_draft_launches`: one row per task of an applied draft that was launched from it (a run
 *   started, or a one-shot run intent recorded), with the task version the person reviewed.
 *   Rows are never changed or deleted, so a replayed launch finds them and creates nothing new.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- The backfill and constraint validation read every row as the owner, which FORCE RLS would
-- hide; relaxed for the owner inside this migration's transaction only (as in 0044).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;

ALTER TABLE plan_drafts
  ADD COLUMN usage_measured boolean NOT NULL DEFAULT false,
  ADD COLUMN dispatch_deadline timestamptz,
  ADD COLUMN reconcile_claim_token uuid,
  ADD COLUMN reconcile_claimed_until timestamptz;

-- Drafts already generating get the deadline the hand-off would have given them.
UPDATE plan_drafts
   SET dispatch_deadline = updated_at
         + make_interval(secs => (limits->>'maxDurationSeconds')::numeric + 900)
 WHERE status = 'generating';

ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_generating_deadline
  CHECK (status <> 'generating' OR dispatch_deadline IS NOT NULL);
CREATE INDEX plan_drafts_stranded_idx ON plan_drafts (dispatch_deadline) WHERE status = 'generating';
-- Monthly spend reads drafts by project and creation month.
CREATE INDEX plan_drafts_project_month_idx ON plan_drafts (tenant_id, project_id, created_at);

ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION plan_draft_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pair text := OLD.status || '>' || NEW.status;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.objective_id, NEW.objective_version, NEW.objective_title,
      NEW.objective_description, NEW.project_id, NEW.project_name, NEW.agent_id, NEW.agent_version,
      NEW.planner_name, NEW.planner_instructions, NEW.model_routes, NEW.limits, NEW.planning_run_id,
      NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.objective_id, OLD.objective_version, OLD.objective_title,
      OLD.objective_description, OLD.project_id, OLD.project_name, OLD.agent_id, OLD.agent_version,
      OLD.planner_name, OLD.planner_instructions, OLD.model_routes, OLD.limits, OLD.planning_run_id,
      OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a plan draft keeps its scope and snapshot' USING ERRCODE = 'check_violation';
  END IF;
  -- The reconciler's lease alone: only on a generating draft, and not a new version.
  IF (NEW.status, NEW.failure_reason, NEW.model_route, NEW.usage, NEW.usage_measured, NEW.generated_at,
      NEW.applied_at, NEW.applied_by, NEW.updated_by, NEW.dispatch_deadline)
     IS NOT DISTINCT FROM
     (OLD.status, OLD.failure_reason, OLD.model_route, OLD.usage, OLD.usage_measured, OLD.generated_at,
      OLD.applied_at, OLD.applied_by, OLD.updated_by, OLD.dispatch_deadline)
     AND (NEW.reconcile_claim_token, NEW.reconcile_claimed_until)
         IS DISTINCT FROM (OLD.reconcile_claim_token, OLD.reconcile_claimed_until) THEN
    IF OLD.status <> 'generating' THEN
      RAISE EXCEPTION 'only a generating plan draft is reconciled' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.status IN ('failed','applied') THEN
    RAISE EXCEPTION 'a % plan draft is final', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF pair NOT IN ('draft>generating','draft>failed','generating>ready','generating>failed','ready>applied') THEN
      RAISE EXCEPTION 'illegal plan draft transition %', pair USING ERRCODE = 'check_violation';
    END IF;
    IF current_user = 'aicos_worker' AND pair NOT IN ('generating>ready','generating>failed') THEN
      RAISE EXCEPTION 'worker may not perform plan draft transition %', pair USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF NEW.dispatch_deadline IS DISTINCT FROM OLD.dispatch_deadline AND pair <> 'draft>generating' THEN
    RAISE EXCEPTION 'the dispatch deadline is set once, at hand-off' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.usage_measured IS DISTINCT FROM OLD.usage_measured
     AND pair NOT IN ('generating>ready','generating>failed','draft>failed') THEN
    RAISE EXCEPTION 'usage is measured once, when the planning run ends' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> 'generating' THEN
    NEW.reconcile_claim_token := NULL;
    NEW.reconcile_claimed_until := NULL;
  END IF;
  NEW.version := OLD.version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- The tenant's service principal (the reconciler) may only fail a generating draft.
CREATE POLICY plan_drafts_service_reconcile ON plan_drafts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.current_user_kind()) = 'service' AND status = 'generating')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.current_user_kind()) = 'service' AND status IN ('generating','failed'));
GRANT UPDATE (dispatch_deadline, usage_measured, reconcile_claim_token, reconcile_claimed_until)
  ON plan_drafts TO app_runtime;
GRANT UPDATE (usage_measured) ON plan_drafts TO aicos_worker;

-- Cross-tenant lease of stranded drafts (same pattern as the push sender and the reconciliation
-- scheduler): ids only; each one is then processed under RLS as its tenant's service principal.
CREATE POLICY plan_drafts_claim_read ON plan_drafts FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'plan-draft-claim');
CREATE POLICY plan_drafts_claim ON plan_drafts FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'plan-draft-claim' AND status = 'generating')
  WITH CHECK (current_setting('app.definer', true) = 'plan-draft-claim' AND status = 'generating');

CREATE FUNCTION auth.claim_stranded_plan_drafts(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, draft_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 drafts for 10 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'plan-draft-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.id FROM public.plan_drafts d
       WHERE d.status = 'generating' AND d.dispatch_deadline < now()
         AND (d.reconcile_claimed_until IS NULL OR d.reconcile_claimed_until < now())
       ORDER BY d.dispatch_deadline
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.plan_drafts d
       SET reconcile_claim_token = v_token,
           reconcile_claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.id = due.id
    RETURNING d.tenant_id, d.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_stranded_plan_drafts(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_stranded_plan_drafts(integer, integer) TO app_runtime;

-- ------------------------------------------------------------------ launches
CREATE TABLE plan_draft_launches (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  task_id uuid NOT NULL,
  -- The task version the person reviewed when authorizing execution.
  task_version integer NOT NULL CHECK (task_version > 0),
  agent_id uuid NOT NULL,
  repository_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('started','authorized')),
  run_id uuid,
  intent_id uuid,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, draft_id, task_id),
  FOREIGN KEY (tenant_id, company_id, draft_id) REFERENCES plan_drafts (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id, run_id) REFERENCES agent_runs (tenant_id, company_id, task_id, id),
  FOREIGN KEY (tenant_id, company_id, intent_id) REFERENCES task_run_intents (tenant_id, company_id, id),
  CHECK ((outcome = 'started') = (run_id IS NOT NULL AND intent_id IS NULL)),
  CHECK ((outcome = 'authorized') = (intent_id IS NOT NULL AND run_id IS NULL))
);
CREATE TRIGGER plan_draft_launches_immutable BEFORE UPDATE OR DELETE ON plan_draft_launches
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE plan_draft_launches ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_draft_launches FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_draft_launches_read ON plan_draft_launches FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY plan_draft_launches_insert ON plan_draft_launches FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND created_by = auth.current_user_id());
REVOKE ALL ON plan_draft_launches FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON plan_draft_launches TO app_runtime;
`.execute(db);
}
