import { sql, type Kysely } from 'kysely';

/**
 * Durable planning dispatch (ADR-0086, the planning counterpart of ADR-0065).
 *
 * A plan draft was committed, then handed to its deterministic workflow `plan-draft-<run id>`
 * after commit. A crash before the hand-off left a `draft` that nothing ever looked at again; a
 * response lost after Temporal accepted the start told the founder to draft a second plan.
 *
 * - `plan_dispatches`: one row per draft, written in the draft-creation transaction (pending).
 *   It binds the draft's planning run id and persisted execution route (composite FK, so neither
 *   can differ from the draft's). The API's after-commit dispatch settles it; a leased
 *   reconciler picks up only stragglers (pending past `due_at`). `started` and `refused` are
 *   final; scope never changes (guard trigger); rows are never deleted.
 * - `expires_at` bounds the retry window: after it nobody starts the workflow any more. A
 *   workflow confirmed missing after it fails the draft (never started, nothing billed); while
 *   Temporal cannot answer, the record stays pending — uncertainty is never turned into failure.
 * - Leases are taken by the definer `auth.claim_pending_plan_dispatches` (FOR UPDATE SKIP LOCKED,
 *   ids and route only); each record is then handled as its tenant's service principal under
 *   RLS, which may move a `draft` to generating (or fail it) for that purpose only.
 * - The stranded-draft (outcome) reconciler no longer claims a draft whose dispatch is still
 *   pending: a confirmed workflow is its business, an unconfirmed hand-off is not.
 * - Backfill: drafts still `draft` from before this migration get an already-expired pending
 *   record, so recovery fails them with the reason instead of starting a stale plan.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE plan_drafts ADD CONSTRAINT plan_drafts_dispatch_key
  UNIQUE (tenant_id, company_id, id, planning_run_id, execution_route);

CREATE TABLE plan_dispatches (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  draft_id uuid NOT NULL,
  planning_run_id uuid NOT NULL,
  workflow_id text NOT NULL,
  execution_route text NOT NULL CHECK (execution_route IN ('legacy','ledger')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','started','refused')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error text CHECK (length(last_error) <= 2000),
  -- The after-commit dispatch has until then; afterwards the reconciler may take it over.
  due_at timestamptz NOT NULL DEFAULT now() + interval '30 seconds',
  -- No workflow is started after it.
  expires_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes',
  claim_token uuid,
  claimed_until timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  PRIMARY KEY (tenant_id, draft_id),
  UNIQUE (draft_id),
  FOREIGN KEY (tenant_id, company_id, draft_id, planning_run_id, execution_route)
    REFERENCES plan_drafts (tenant_id, company_id, id, planning_run_id, execution_route),
  CHECK (workflow_id = 'plan-draft-' || planning_run_id::text),
  CHECK ((state = 'pending') = (settled_at IS NULL))
);
CREATE INDEX plan_dispatches_pending_idx ON plan_dispatches (due_at) WHERE state = 'pending';

CREATE FUNCTION plan_dispatch_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.tenant_id, NEW.company_id, NEW.draft_id, NEW.planning_run_id, NEW.workflow_id, NEW.execution_route,
      NEW.expires_at, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.company_id, OLD.draft_id, OLD.planning_run_id, OLD.workflow_id,
      OLD.execution_route, OLD.expires_at, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a plan dispatch keeps its scope' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.state <> 'pending' THEN
    RAISE EXCEPTION 'a % plan dispatch is final', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER plan_dispatches_guard BEFORE UPDATE ON plan_dispatches
  FOR EACH ROW EXECUTE FUNCTION plan_dispatch_guard();
CREATE TRIGGER plan_dispatches_no_delete BEFORE DELETE ON plan_dispatches
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- Drafts stranded before this migration: an expired record, so recovery fails them (never started).
ALTER TABLE plan_drafts NO FORCE ROW LEVEL SECURITY;
INSERT INTO plan_dispatches (tenant_id, company_id, draft_id, planning_run_id, workflow_id, execution_route,
                             due_at, expires_at, created_by, created_at)
SELECT d.tenant_id, d.company_id, d.id, d.planning_run_id, 'plan-draft-' || d.planning_run_id::text,
       d.execution_route, now(), d.created_at, d.created_by, d.created_at
  FROM plan_drafts d WHERE d.status = 'draft';
ALTER TABLE plan_drafts FORCE ROW LEVEL SECURITY;

ALTER TABLE plan_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE plan_dispatches FORCE ROW LEVEL SECURITY;
CREATE POLICY plan_dispatches_read ON plan_dispatches FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Written with the draft, by the person whose transaction created it.
CREATE POLICY plan_dispatches_insert ON plan_dispatches FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND created_by = auth.current_user_id() AND state = 'pending');
-- Settled by whoever dispatched after commit, or by the tenant's service principal (reconciler).
CREATE POLICY plan_dispatches_update ON plan_dispatches FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()) AND state = 'pending')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
REVOKE ALL ON plan_dispatches FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON plan_dispatches TO app_runtime;
GRANT UPDATE (state, attempts, last_error, due_at, settled_at) ON plan_dispatches TO app_runtime;

-- The service principal recovering a dispatch may hand a draft over (generating) or, once the
-- window has passed without a workflow, fail it. Nothing else on a draft that never started.
CREATE POLICY plan_drafts_service_dispatch ON plan_drafts FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (SELECT auth.current_user_kind()) = 'service' AND status = 'draft')
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.current_user_kind()) = 'service' AND status IN ('generating','failed'));

-- Cross-tenant lease of overdue dispatches (same pattern as run dispatches, 0051).
CREATE POLICY plan_dispatches_claim_read ON plan_dispatches FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) IN ('plan-dispatch-claim','plan-draft-claim'));
CREATE POLICY plan_dispatches_claim ON plan_dispatches FOR UPDATE TO aicos_owner
  USING (current_setting('app.definer', true) = 'plan-dispatch-claim' AND state = 'pending')
  WITH CHECK (current_setting('app.definer', true) = 'plan-dispatch-claim' AND state = 'pending');

CREATE FUNCTION auth.claim_pending_plan_dispatches(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, draft_id uuid, claim_token uuid, execution_route text)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR p_lease_seconds IS NULL
     OR p_lease_seconds NOT BETWEEN 10 AND 3600 THEN
    RAISE EXCEPTION 'claim between 1 and 100 dispatches for 10 to 3600 seconds' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM set_config('app.definer', 'plan-dispatch-claim', true);
  RETURN QUERY
    WITH due AS (
      SELECT d.tenant_id, d.draft_id FROM public.plan_dispatches d
       WHERE d.state = 'pending' AND d.due_at < now()
         AND (d.claimed_until IS NULL OR d.claimed_until < now())
       ORDER BY d.due_at
       LIMIT p_limit
       FOR UPDATE SKIP LOCKED
    )
    UPDATE public.plan_dispatches d
       SET claim_token = v_token,
           claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.tenant_id = due.tenant_id AND d.draft_id = due.draft_id
    RETURNING d.tenant_id, d.draft_id, v_token, d.execution_route;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_pending_plan_dispatches(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_pending_plan_dispatches(integer, integer) TO app_runtime;

-- The outcome reconciler leaves a draft alone while its hand-off is unconfirmed.
CREATE OR REPLACE FUNCTION auth.claim_stranded_plan_drafts(p_limit integer, p_lease_seconds integer)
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
         AND NOT EXISTS (SELECT 1 FROM public.plan_dispatches p
                          WHERE p.tenant_id = d.tenant_id AND p.draft_id = d.id AND p.state = 'pending')
       ORDER BY d.dispatch_deadline
       LIMIT p_limit
       FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE public.plan_drafts d
       SET reconcile_claim_token = v_token,
           reconcile_claimed_until = now() + make_interval(secs => p_lease_seconds)
      FROM due WHERE d.id = due.id
    RETURNING d.tenant_id, d.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
`.execute(db);
}
