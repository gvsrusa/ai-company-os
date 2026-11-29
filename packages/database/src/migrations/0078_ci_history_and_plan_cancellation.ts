import { sql, type Kysely } from 'kysely';

/**
 * CI history of a release revision, and cancelling a plan before it spends (ADR-0091; amends
 * ADR-0085 and ADR-0086).
 *
 * CI history loads:
 * - `ci_history_loads`: one immutable row per "Load CI history" of a recorded build or
 *   deployment. It names its subject (exactly one of build or deployment, composite FKs), the
 *   repository and revision read, how completely GitHub's run listing for that revision was read
 *   (`listing`), and per run attempt whether its record was fetched, was already recorded, is a
 *   visible gap (GitHub has no such attempt, refused it, or answered for another run, attempt,
 *   revision or repository) or was not read (request budget, rate limit). Builds themselves are
 *   written by the same per-run-locked rules as a build sync (0072); a gap is never a build.
 *
 * Plan cancellation:
 * - `plan_drafts.status` gains `cancelled` (final), with who and when (`cancelled_by`,
 *   `cancelled_at`) and whether a model call had already been authorized when it was cancelled
 *   (`cancelled_after_call`). `draft>cancelled` and `generating>cancelled` only, by a person: the
 *   creator, or an owner/admin (restrictive policy). A cancelled draft never gets tasks.
 * - The worker may record, once, the usage of a call that was in flight when the draft was
 *   cancelled (usage, usage_measured, model_route, generated_at); nothing else changes on it.
 * - `plan_dispatches.state` gains `cancelled` (final): a pending hand-off is withdrawn, so neither
 *   the after-commit dispatch, a client replay nor the reconciler starts it.
 * - The fence: every model-spend reservation of a planning run takes `plan_generation_lock` and
 *   requires the draft to be generating (trigger), and cancellation takes the same lock first.
 *   Whichever commits first decides: a reservation committed before the cancellation is seen by
 *   it (the call may be in flight; its charge stays on the ledger), and none is authorized after.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
-- ------------------------------------------------------------------ CI history loads
CREATE TABLE ci_history_loads (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  application_id uuid NOT NULL,
  repository_id uuid NOT NULL,
  build_id uuid,
  deployment_id uuid,
  revision text NOT NULL CHECK (revision ~ '^[0-9a-f]{40}$'),
  result text NOT NULL CHECK (result IN ('complete','gaps','budget_exhausted','interrupted')),
  listing jsonb NOT NULL CHECK (jsonb_typeof(listing) = 'object' AND octet_length(listing::text) <= 4096),
  attempts jsonb NOT NULL
    CHECK (jsonb_typeof(attempts) = 'array' AND octet_length(attempts::text) <= 262144),
  requests integer NOT NULL CHECK (requests >= 0),
  recorded integer NOT NULL CHECK (recorded >= 0),
  updated integer NOT NULL CHECK (updated >= 0),
  loaded_by uuid NOT NULL,
  observed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((build_id IS NULL) <> (deployment_id IS NULL)),
  FOREIGN KEY (tenant_id, company_id, application_id) REFERENCES applications (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, repository_id) REFERENCES repositories (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, build_id) REFERENCES builds (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, deployment_id) REFERENCES deployments (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, loaded_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX ci_history_loads_revision_idx
  ON ci_history_loads (tenant_id, repository_id, revision, created_at DESC);
CREATE INDEX ci_history_loads_application_idx
  ON ci_history_loads (tenant_id, application_id, created_at DESC);
CREATE TRIGGER ci_history_loads_immutable BEFORE UPDATE OR DELETE ON ci_history_loads
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE ci_history_loads ENABLE ROW LEVEL SECURITY;
ALTER TABLE ci_history_loads FORCE ROW LEVEL SECURITY;
CREATE POLICY ci_history_loads_read ON ci_history_loads FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY ci_history_loads_insert ON ci_history_loads FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND loaded_by = auth.current_user_id());
REVOKE ALL ON ci_history_loads FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON ci_history_loads TO app_runtime;

-- ------------------------------------------------------------------ plan cancellation
-- Validating the new FK reads every tenant's rows as the owner, which FORCE RLS would hide;
-- relaxed for the owner inside this migration's transaction only (as in 0072).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_dispatches NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_drafts
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancelled_by uuid,
  ADD COLUMN cancelled_after_call boolean;
ALTER TABLE plan_drafts DROP CONSTRAINT plan_drafts_status_check;
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_status_check
  CHECK (status IN ('draft','generating','ready','failed','applied','cancelled'));
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_cancelled
  CHECK ((status = 'cancelled')
         = (cancelled_at IS NOT NULL AND cancelled_by IS NOT NULL AND cancelled_after_call IS NOT NULL));
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_cancelled_by_fk
  FOREIGN KEY (tenant_id, cancelled_by) REFERENCES memberships (tenant_id, user_id);
ALTER TABLE plan_dispatches DROP CONSTRAINT plan_dispatches_state_check;
ALTER TABLE plan_dispatches ADD CONSTRAINT plan_dispatches_state_check
  CHECK (state IN ('pending','started','refused','cancelled'));
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE plan_dispatches FORCE ROW LEVEL SECURITY;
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
      NEW.applied_at, NEW.applied_by, NEW.updated_by, NEW.dispatch_deadline, NEW.cancelled_at,
      NEW.cancelled_by, NEW.cancelled_after_call)
     IS NOT DISTINCT FROM
     (OLD.status, OLD.failure_reason, OLD.model_route, OLD.usage, OLD.usage_measured, OLD.generated_at,
      OLD.applied_at, OLD.applied_by, OLD.updated_by, OLD.dispatch_deadline, OLD.cancelled_at,
      OLD.cancelled_by, OLD.cancelled_after_call)
     AND (NEW.reconcile_claim_token, NEW.reconcile_claimed_until)
         IS DISTINCT FROM (OLD.reconcile_claim_token, OLD.reconcile_claimed_until) THEN
    IF OLD.status <> 'generating' THEN
      RAISE EXCEPTION 'only a generating plan draft is reconciled' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  -- A call in flight when the draft was cancelled: the worker records its usage once, nothing else.
  IF OLD.status = 'cancelled' THEN
    IF current_user = 'aicos_worker' AND NEW.status = 'cancelled' AND OLD.generated_at IS NULL
       AND NEW.generated_at IS NOT NULL
       AND (NEW.failure_reason, NEW.applied_at, NEW.applied_by, NEW.updated_by, NEW.dispatch_deadline,
            NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_after_call)
           IS NOT DISTINCT FROM
           (OLD.failure_reason, OLD.applied_at, OLD.applied_by, OLD.updated_by, OLD.dispatch_deadline,
            OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_after_call) THEN
      NEW.version := OLD.version + 1;
      NEW.updated_at := now();
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'a cancelled plan draft is final' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.status IN ('failed','applied') THEN
    RAISE EXCEPTION 'a % plan draft is final', OLD.status USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status <> OLD.status THEN
    IF pair NOT IN ('draft>generating','draft>failed','generating>ready','generating>failed','ready>applied',
                    'draft>cancelled','generating>cancelled') THEN
      RAISE EXCEPTION 'illegal plan draft transition %', pair USING ERRCODE = 'check_violation';
    END IF;
    IF current_user = 'aicos_worker' AND pair NOT IN ('generating>ready','generating>failed') THEN
      RAISE EXCEPTION 'worker may not perform plan draft transition %', pair USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;
  IF (NEW.cancelled_at, NEW.cancelled_by, NEW.cancelled_after_call)
     IS DISTINCT FROM (OLD.cancelled_at, OLD.cancelled_by, OLD.cancelled_after_call)
     AND pair NOT IN ('draft>cancelled','generating>cancelled') THEN
    RAISE EXCEPTION 'a plan draft records its cancellation once, when it is cancelled' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.dispatch_deadline IS DISTINCT FROM OLD.dispatch_deadline AND pair <> 'draft>generating' THEN
    RAISE EXCEPTION 'the dispatch deadline is set once, at hand-off' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.usage_measured IS DISTINCT FROM OLD.usage_measured
     AND pair NOT IN ('generating>ready','generating>failed','draft>failed','draft>cancelled','generating>cancelled') THEN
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

-- Only the creator, or an owner/admin, cancels a draft, as themselves.
CREATE POLICY plan_drafts_cancel_by ON plan_drafts AS RESTRICTIVE FOR UPDATE TO app_runtime
  USING (true)
  WITH CHECK (status <> 'cancelled'
              OR (cancelled_by = auth.current_user_id()
                  AND (created_by = auth.current_user_id()
                       OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin'))));
GRANT UPDATE (cancelled_at, cancelled_by, cancelled_after_call) ON plan_drafts TO app_runtime;

-- Serializes the authorization of a planning call with the cancellation of its draft.
CREATE FUNCTION plan_generation_lock(draft uuid) RETURNS void LANGUAGE sql AS $$
  SELECT pg_advisory_xact_lock(hashtextextended('plan_generation:' || draft::text, 0));
$$;
REVOKE ALL ON FUNCTION plan_generation_lock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION plan_generation_lock(uuid) TO app_runtime;

-- Runs inside auth.model_spend_reserve (definer, current planning run only): no call of a
-- planning run is authorized unless its draft is generating once the lock is held.
CREATE FUNCTION plan_generation_fence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.plan_draft_id IS NULL THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('plan_generation:' || NEW.plan_draft_id::text, 0));
  IF NOT EXISTS (SELECT 1 FROM public.plan_drafts d
                  WHERE d.tenant_id = NEW.tenant_id AND d.id = NEW.plan_draft_id AND d.status = 'generating') THEN
    RAISE EXCEPTION 'plan_generation_stopped: the plan draft is no longer generating; no call is authorized'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER model_spend_reservations_plan_fence BEFORE INSERT ON model_spend_reservations
  FOR EACH ROW EXECUTE FUNCTION plan_generation_fence();
`.execute(db);
}
