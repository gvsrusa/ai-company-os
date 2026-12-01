/**
 * ADR-0201: a founder-approved mandate for one task and a platform-started handoff to one reviewer.
 *
 * - `run_mandates`: the terms a sponsor approved before launch: task, implementing agent, the one
 *   eligible reviewer agent, permitted operations, total budget and the reviewer's reserved share
 *   of it, expiry. A sponsor (owner, admin or member, as themselves) creates it; the sponsor or an
 *   owner/admin revokes it. Terms never change: a change is a new mandate. `version` is the
 *   compare-and-set token for revocation.
 * - `agent_runs.mandate_id`: set on the implementing run started under the mandate and on the
 *   review child the platform starts for it.
 * - `run_handoffs`: one per mandated parent run (UNIQUE parent_run_id, so a duplicate delivery
 *   creates one child), with a stable request id, the bound recipient, the child run once started
 *   or why none was. Created and claimed only through `auth.claim_mandate_handoffs`.
 * - `run_effect_fence` refuses every further effect of a run whose mandate is revoked or expired
 *   (`run_effect_refused: mandate_inactive: …`), parent or child, including after a resume.
 */
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY;
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships NO FORCE ROW LEVEL SECURITY;

CREATE TABLE run_mandates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  task_id uuid NOT NULL,
  sponsor_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  reviewer_agent_id uuid NOT NULL,
  permitted_operations text[] NOT NULL
    CHECK (permitted_operations <@ ARRAY['implement','request_review']::text[]
           AND 'implement' = ANY (permitted_operations)),
  budget_micros bigint NOT NULL CHECK (budget_micros > 0),
  review_share_micros bigint NOT NULL CHECK (review_share_micros >= 0),
  expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  revoked_by uuid,
  revoked_at timestamptz,
  revoked_reason text CHECK (length(revoked_reason) BETWEEN 1 AND 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, company_id, id),
  CHECK (review_share_micros < budget_micros),
  CHECK (agent_id <> reviewer_agent_id),
  CHECK (expires_at > created_at),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by IS NOT NULL AND revoked_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, sponsor_id) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, revoked_by) REFERENCES memberships (tenant_id, user_id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, reviewer_agent_id) REFERENCES agents (tenant_id, company_id, id)
);
CREATE INDEX run_mandates_task ON run_mandates (tenant_id, task_id, created_at DESC);

ALTER TABLE agent_runs ADD COLUMN mandate_id uuid;
ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_mandate
  FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES run_mandates (tenant_id, company_id, id);
GRANT INSERT (mandate_id) ON agent_runs TO app_runtime;

CREATE TABLE run_handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  mandate_id uuid NOT NULL,
  parent_run_id uuid NOT NULL,
  recipient_agent_id uuid NOT NULL,
  request_id uuid NOT NULL DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','started','refused')),
  child_run_id uuid,
  refused_reason text CHECK (length(refused_reason) BETWEEN 1 AND 1000),
  claim_token uuid,
  claimed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz,
  UNIQUE (tenant_id, parent_run_id),
  UNIQUE (tenant_id, request_id),
  CHECK ((state = 'started') = (child_run_id IS NOT NULL)),
  CHECK ((state = 'refused') = (refused_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, parent_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, child_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, recipient_agent_id) REFERENCES agents (tenant_id, company_id, id)
);

ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE tasks FORCE ROW LEVEL SECURITY;
ALTER TABLE agents FORCE ROW LEVEL SECURITY;
ALTER TABLE memberships FORCE ROW LEVEL SECURITY;

-- Terms are immutable; only revocation changes a row, once.
CREATE FUNCTION run_mandate_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status <> 'active' OR NEW.status <> 'revoked'
     OR (NEW.task_id, NEW.sponsor_id, NEW.agent_id, NEW.reviewer_agent_id, NEW.permitted_operations,
         NEW.budget_micros, NEW.review_share_micros, NEW.expires_at, NEW.created_at)
        IS DISTINCT FROM
        (OLD.task_id, OLD.sponsor_id, OLD.agent_id, OLD.reviewer_agent_id, OLD.permitted_operations,
         OLD.budget_micros, OLD.review_share_micros, OLD.expires_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a mandate''s terms never change; only an active mandate can be revoked'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_mandate_guard() FROM PUBLIC;
CREATE TRIGGER run_mandates_guard BEFORE UPDATE ON run_mandates
  FOR EACH ROW EXECUTE FUNCTION run_mandate_guard();
CREATE TRIGGER run_mandates_no_delete BEFORE DELETE ON run_mandates
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_mandates ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_mandates FORCE ROW LEVEL SECURITY;
ALTER TABLE run_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_handoffs FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_mandates, run_handoffs FROM PUBLIC, app_runtime, aicos_worker;

CREATE POLICY run_mandates_read ON run_mandates FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_mandates_create ON run_mandates FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member')
              AND sponsor_id = auth.current_user_id());
CREATE POLICY run_mandates_revoke ON run_mandates FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (sponsor_id = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')))
  WITH CHECK (tenant_id = auth.current_tenant_id() AND revoked_by = auth.current_user_id());
GRANT SELECT ON run_mandates TO app_runtime;
GRANT INSERT (tenant_id, company_id, task_id, sponsor_id, agent_id, reviewer_agent_id,
              permitted_operations, budget_micros, review_share_micros, expires_at)
  ON run_mandates TO app_runtime;
GRANT UPDATE (status, revoked_by, revoked_reason) ON run_mandates TO app_runtime;

CREATE POLICY run_handoffs_read ON run_handoffs FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
-- Settled only by the tenant's service principal holding the claim.
CREATE POLICY run_handoffs_settle ON run_handoffs FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service'
         AND state = 'requested')
  WITH CHECK (tenant_id = auth.current_tenant_id());
GRANT SELECT ON run_handoffs TO app_runtime;
GRANT UPDATE (state, child_run_id, refused_reason, decided_at, claim_token, claimed_until)
  ON run_handoffs TO app_runtime;

-- The service principal starts the review child: it writes the pinned evidence too.
DROP POLICY run_review_bundles_write ON run_review_bundles;
CREATE POLICY run_review_bundles_write ON run_review_bundles FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin','member','service')
              AND created_by = auth.current_user_id());

-- Creates the handoff for every finished, mandated parent with a recorded pull request (once,
-- whatever the delivery count), then leases up to p_limit requested handoffs.
CREATE POLICY agent_runs_handoff_claim ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim');
CREATE POLICY run_mandates_handoff_claim ON run_mandates FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim');
CREATE POLICY run_handoffs_handoff_claim ON run_handoffs FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim')
  WITH CHECK (current_setting('app.definer', true) = 'handoff-claim');
CREATE FUNCTION auth.claim_mandate_handoffs(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, handoff_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.definer', 'handoff-claim', true);
  INSERT INTO public.run_handoffs (tenant_id, company_id, mandate_id, parent_run_id, recipient_agent_id)
  SELECT r.tenant_id, r.company_id, m.id, r.id, m.reviewer_agent_id
    FROM public.agent_runs r
    JOIN public.run_mandates m ON m.tenant_id = r.tenant_id AND m.id = r.mandate_id
   WHERE r.state = 'succeeded' AND r.review_of_run_id IS NULL
     AND 'request_review' = ANY (m.permitted_operations)
     AND EXISTS (SELECT 1 FROM public.pull_requests p WHERE p.tenant_id = r.tenant_id AND p.run_id = r.id)
  ON CONFLICT (tenant_id, parent_run_id) DO NOTHING;
  RETURN QUERY
  UPDATE public.run_handoffs h SET claim_token = v_token,
         claimed_until = now() + make_interval(secs => p_lease_seconds)
   WHERE h.id IN (SELECT k.id FROM public.run_handoffs k
                   WHERE k.state = 'requested' AND (k.claimed_until IS NULL OR k.claimed_until < now())
                   ORDER BY k.created_at LIMIT p_limit FOR UPDATE SKIP LOCKED)
  RETURNING h.tenant_id, h.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_mandate_handoffs(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_mandate_handoffs(integer, integer) TO app_runtime;
CREATE POLICY pull_requests_handoff_claim ON pull_requests FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim');

-- The mandate fence: a revoked or expired mandate stops every further effect of its runs.
CREATE POLICY run_mandates_fence ON run_mandates FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'mandate-fence' AND tenant_id = auth.current_tenant_id());
CREATE POLICY agent_runs_mandate_fence ON agent_runs FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'mandate-fence' AND tenant_id = auth.current_tenant_id());
CREATE FUNCTION mandate_fence(p_tenant uuid, p_run uuid) RETURNS void
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_prev text; v_status text; v_expires timestamptz; v_reason text;
BEGIN
  IF p_tenant IS DISTINCT FROM auth.current_tenant_id() THEN
    RETURN;
  END IF;
  v_prev := coalesce(current_setting('app.definer', true), '');
  PERFORM set_config('app.definer', 'mandate-fence', true);
  SELECT m.status, m.expires_at, m.revoked_reason INTO v_status, v_expires, v_reason
    FROM public.agent_runs r JOIN public.run_mandates m ON m.tenant_id = r.tenant_id AND m.id = r.mandate_id
   WHERE r.tenant_id = p_tenant AND r.id = p_run;
  PERFORM set_config('app.definer', v_prev, true);
  IF v_status = 'revoked' THEN
    RAISE EXCEPTION 'run_effect_refused: mandate_inactive: the mandate this run works under was revoked (%); no further effect is authorized', v_reason
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF v_expires IS NOT NULL AND clock_timestamp() >= v_expires THEN
    RAISE EXCEPTION 'run_effect_refused: mandate_inactive: the mandate this run works under expired at %; no further effect is authorized', v_expires
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;
REVOKE ALL ON FUNCTION mandate_fence(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION mandate_fence(uuid, uuid) TO aicos_worker, app_runtime;

CREATE OR REPLACE FUNCTION run_effect_fence(p_tenant uuid, p_run uuid) RETURNS timestamptz
  LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog, pg_temp
AS $$
DECLARE v_state text; v_cancel timestamptz; v_deadline timestamptz;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('run_effect:' || p_run::text, 0));
  SELECT r.state, r.cancel_requested_at, r.deadline_at INTO v_state, v_cancel, v_deadline
    FROM public.agent_runs r WHERE r.tenant_id = p_tenant AND r.id = p_run;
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
  -- ADR-0199 (migration 0182): quarantined knowledge stops exposed runs.
  PERFORM public.knowledge_quarantine_fence(p_tenant, p_run);
  PERFORM public.mandate_fence(p_tenant, p_run);
  RETURN v_deadline;
END $$;
