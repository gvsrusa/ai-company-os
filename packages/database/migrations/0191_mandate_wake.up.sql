/**
 * ADR-0208: wake a mandate's work once its reviews come back with findings.
 *
 * - `address_findings` is a new permitted operation: when every started review of the implementing
 *   run has finished and at least one reported findings, the platform starts one follow-up
 *   implementing run that receives the findings as reviewer feedback.
 * - `run_wakes`: one per implementing parent (UNIQUE), whatever the number of deliveries or
 *   restarts; created and leased only by `auth.claim_mandate_wakes`, settled by the tenant's
 *   service principal. The wait itself is these records: nothing occupies an execution slot while
 *   reviews run or while nobody has started the follow-up.
 * - The follow-up runs under current authority, rechecked at wake (mandate active and unexpired,
 *   sponsor active, company and fleet open, implementer active) and with what is left of the
 *   implementer's budget.
 */
ALTER TABLE run_mandates DROP CONSTRAINT run_mandates_permitted_operations_check;
ALTER TABLE run_mandates ADD CONSTRAINT run_mandates_permitted_operations_check
  CHECK (permitted_operations <@ ARRAY['implement','request_review','address_findings']::text[]
         AND 'implement' = ANY (permitted_operations)
         AND (NOT ('address_findings' = ANY (permitted_operations)) OR 'request_review' = ANY (permitted_operations)));

ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
CREATE TABLE run_wakes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  mandate_id uuid NOT NULL,
  parent_run_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'requested' CHECK (state IN ('requested','started','refused')),
  followup_run_id uuid,
  refused_reason text CHECK (length(refused_reason) BETWEEN 1 AND 1000),
  claim_token uuid,
  claimed_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_at timestamptz,
  UNIQUE (tenant_id, parent_run_id),
  CHECK ((state = 'started') = (followup_run_id IS NOT NULL)),
  CHECK ((state = 'refused') = (refused_reason IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, parent_run_id) REFERENCES agent_runs (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, followup_run_id) REFERENCES agent_runs (tenant_id, company_id, id)
);
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

ALTER TABLE run_wakes ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_wakes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_wakes FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_wakes_read ON run_wakes FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_wakes_settle ON run_wakes FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id()
         AND (SELECT auth.membership_role(auth.current_tenant_id())) = 'service' AND state = 'requested')
  WITH CHECK (tenant_id = auth.current_tenant_id());
GRANT SELECT ON run_wakes TO app_runtime;
GRANT UPDATE (state, followup_run_id, refused_reason, decided_at, claim_token, claimed_until) ON run_wakes TO app_runtime;
CREATE POLICY run_wakes_claim ON run_wakes FOR ALL TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim')
  WITH CHECK (current_setting('app.definer', true) = 'handoff-claim');
CREATE POLICY run_review_findings_claim ON run_review_findings FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim');

CREATE FUNCTION auth.claim_mandate_wakes(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, wake_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.definer', 'handoff-claim', true);
  -- Every started review of the parent has ended, and at least one reported findings.
  INSERT INTO public.run_wakes (tenant_id, company_id, mandate_id, parent_run_id)
  SELECT p.tenant_id, p.company_id, m.id, p.id
    FROM public.agent_runs p
    JOIN public.run_mandates m ON m.tenant_id = p.tenant_id AND m.id = p.mandate_id
   WHERE p.review_of_run_id IS NULL AND p.state = 'succeeded'
     AND 'address_findings' = ANY (m.permitted_operations)
     AND EXISTS (SELECT 1 FROM public.run_handoffs h WHERE h.tenant_id = p.tenant_id AND h.parent_run_id = p.id AND h.state = 'started')
     AND NOT EXISTS (SELECT 1 FROM public.run_handoffs h WHERE h.tenant_id = p.tenant_id AND h.parent_run_id = p.id AND h.state = 'requested')
     AND NOT EXISTS (SELECT 1 FROM public.run_handoffs h JOIN public.agent_runs c ON c.tenant_id = h.tenant_id AND c.id = h.child_run_id
                      WHERE h.tenant_id = p.tenant_id AND h.parent_run_id = p.id AND c.state IN ('queued','running'))
     AND EXISTS (SELECT 1 FROM public.run_handoffs h JOIN public.run_review_findings f ON f.tenant_id = h.tenant_id AND f.run_id = h.child_run_id
                  WHERE h.tenant_id = p.tenant_id AND h.parent_run_id = p.id)
  ON CONFLICT (tenant_id, parent_run_id) DO NOTHING;
  RETURN QUERY
  UPDATE public.run_wakes w SET claim_token = v_token,
         claimed_until = now() + make_interval(secs => p_lease_seconds)
   WHERE w.id IN (SELECT k.id FROM public.run_wakes k
                   WHERE k.state = 'requested' AND (k.claimed_until IS NULL OR k.claimed_until < now())
                   ORDER BY k.created_at LIMIT p_limit FOR UPDATE SKIP LOCKED)
  RETURNING w.tenant_id, w.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
REVOKE ALL ON FUNCTION auth.claim_mandate_wakes(integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.claim_mandate_wakes(integer, integer) TO app_runtime;
