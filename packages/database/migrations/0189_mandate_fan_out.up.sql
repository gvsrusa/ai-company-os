/**
 * ADR-0206: bounded fan-out to graders and advisers under one mandate, with a tree-wide budget.
 *
 * - `run_mandate_recipients`: besides the primary reviewer, up to three graders or advisers a
 *   mandate names at approval, each with the share of the review pool it asks for. Requests may add
 *   up to more than the pool; reservations, not requests, are bounded.
 * - `run_handoffs` now has one row per (parent run, recipient) and records the role and the
 *   budget actually reserved. A child is started only if its whole requested share is still free
 *   in the pool (`review_share_micros` minus what started children reserved), checked under a lock
 *   on the mandate row, so two children competing for the last allowance cannot both get it.
 * - Every child is a read-only review run (ADR-0197) whose cost limit is its reservation.
 */
ALTER TABLE agents NO FORCE ROW LEVEL SECURITY;

CREATE TABLE run_mandate_recipients (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  mandate_id uuid NOT NULL,
  agent_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('grader','adviser')),
  requested_share_micros bigint NOT NULL CHECK (requested_share_micros > 0),
  PRIMARY KEY (tenant_id, mandate_id, agent_id),
  FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, agent_id) REFERENCES agents (tenant_id, company_id, id)
);
ALTER TABLE agents FORCE ROW LEVEL SECURITY;

-- Recipients are part of the approved terms: written with the mandate, never changed.
CREATE FUNCTION run_mandate_recipient_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_m record; v_n integer;
BEGIN
  SELECT m.agent_id, m.reviewer_agent_id, m.review_share_micros, m.created_at INTO v_m
    FROM public.run_mandates m WHERE m.tenant_id = NEW.tenant_id AND m.id = NEW.mandate_id;
  IF v_m.created_at < clock_timestamp() - interval '1 minute' OR v_m.created_at > clock_timestamp() THEN
    RAISE EXCEPTION 'recipients are named when the mandate is approved' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.agent_id IN (v_m.agent_id, v_m.reviewer_agent_id) THEN
    RAISE EXCEPTION 'a grader or adviser is someone other than the implementer and the reviewer'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.requested_share_micros > v_m.review_share_micros THEN
    RAISE EXCEPTION 'a share cannot exceed the review pool' USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO v_n FROM public.run_mandate_recipients r
   WHERE r.tenant_id = NEW.tenant_id AND r.mandate_id = NEW.mandate_id;
  IF v_n >= 3 THEN
    RAISE EXCEPTION 'at most three graders or advisers' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_mandate_recipient_guard() FROM PUBLIC;
CREATE TRIGGER run_mandate_recipients_guard BEFORE INSERT ON run_mandate_recipients
  FOR EACH ROW EXECUTE FUNCTION run_mandate_recipient_guard();
CREATE TRIGGER run_mandate_recipients_immutable BEFORE UPDATE OR DELETE ON run_mandate_recipients
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

ALTER TABLE run_mandate_recipients ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_mandate_recipients FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_mandate_recipients FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_mandate_recipients_read ON run_mandate_recipients FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_mandate_recipients_write ON run_mandate_recipients FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND EXISTS (SELECT 1 FROM run_mandates m WHERE m.tenant_id = run_mandate_recipients.tenant_id
                            AND m.id = run_mandate_recipients.mandate_id AND m.sponsor_id = auth.current_user_id()));
GRANT SELECT ON run_mandate_recipients TO app_runtime;
GRANT INSERT (tenant_id, company_id, mandate_id, agent_id, role, requested_share_micros)
  ON run_mandate_recipients TO app_runtime;
CREATE POLICY run_mandate_recipients_handoff_claim ON run_mandate_recipients FOR SELECT TO aicos_owner
  USING (current_setting('app.definer', true) = 'handoff-claim');

-- Several recipients review the same run at once: one live review per reviewer per run.
ALTER TABLE agent_runs NO FORCE ROW LEVEL SECURITY;
DROP INDEX agent_runs_one_live_review;
CREATE UNIQUE INDEX agent_runs_one_live_review ON agent_runs (tenant_id, review_of_run_id, agent_id)
  WHERE state IN ('queued','running') AND review_of_run_id IS NOT NULL;
ALTER TABLE agent_runs FORCE ROW LEVEL SECURITY;

ALTER TABLE run_handoffs DROP CONSTRAINT run_handoffs_tenant_id_parent_run_id_key;
ALTER TABLE run_handoffs ADD CONSTRAINT run_handoffs_one_per_recipient
  UNIQUE (tenant_id, parent_run_id, recipient_agent_id);
ALTER TABLE run_handoffs ADD COLUMN role text NOT NULL DEFAULT 'reviewer'
  CHECK (role IN ('reviewer','grader','adviser'));
ALTER TABLE run_handoffs ADD COLUMN requested_share_micros bigint CHECK (requested_share_micros > 0);
ALTER TABLE run_handoffs ADD COLUMN reserved_micros bigint CHECK (reserved_micros >= 0);
ALTER TABLE run_handoffs NO FORCE ROW LEVEL SECURITY;
ALTER TABLE run_mandates NO FORCE ROW LEVEL SECURITY;
-- Handoffs started before this migration reserved the whole review pool.
UPDATE run_handoffs h SET reserved_micros = m.review_share_micros, requested_share_micros = greatest(m.review_share_micros, 1)
  FROM run_mandates m WHERE m.tenant_id = h.tenant_id AND m.id = h.mandate_id AND h.state = 'started';
ALTER TABLE run_handoffs FORCE ROW LEVEL SECURITY;
ALTER TABLE run_mandates FORCE ROW LEVEL SECURITY;
ALTER TABLE run_handoffs ADD CONSTRAINT run_handoffs_reserved_when_started
  CHECK ((state = 'started') = (reserved_micros IS NOT NULL));
GRANT UPDATE (reserved_micros) ON run_handoffs TO app_runtime;

CREATE OR REPLACE FUNCTION auth.claim_mandate_handoffs(p_limit integer, p_lease_seconds integer)
  RETURNS TABLE (tenant_id uuid, handoff_id uuid, claim_token uuid)
  LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
#variable_conflict use_column
DECLARE v_token uuid := gen_random_uuid();
BEGIN
  PERFORM set_config('app.definer', 'handoff-claim', true);
  -- The primary reviewer, then every grader and adviser, once per published parent.
  INSERT INTO public.run_handoffs (tenant_id, company_id, mandate_id, parent_run_id, recipient_agent_id, role, requested_share_micros)
  SELECT r.tenant_id, r.company_id, m.id, r.id, x.agent_id, x.role, x.share
    FROM public.agent_runs r
    JOIN public.run_mandates m ON m.tenant_id = r.tenant_id AND m.id = r.mandate_id
    CROSS JOIN LATERAL (
      SELECT m.reviewer_agent_id AS agent_id, 'reviewer'::text AS role,
             greatest(m.review_share_micros - coalesce((SELECT sum(c.requested_share_micros) FROM public.run_mandate_recipients c
                                                         WHERE c.tenant_id = m.tenant_id AND c.mandate_id = m.id), 0), 1) AS share
      UNION ALL
      SELECT c.agent_id, c.role, c.requested_share_micros FROM public.run_mandate_recipients c
       WHERE c.tenant_id = m.tenant_id AND c.mandate_id = m.id
    ) x
   WHERE r.state = 'succeeded' AND r.review_of_run_id IS NULL
     AND 'request_review' = ANY (m.permitted_operations)
     AND EXISTS (SELECT 1 FROM public.pull_requests p WHERE p.tenant_id = r.tenant_id AND p.run_id = r.id)
  ON CONFLICT (tenant_id, parent_run_id, recipient_agent_id) DO NOTHING;
  RETURN QUERY
  UPDATE public.run_handoffs h SET claim_token = v_token,
         claimed_until = now() + make_interval(secs => p_lease_seconds)
   WHERE h.id IN (SELECT k.id FROM public.run_handoffs k
                   WHERE k.state = 'requested' AND (k.claimed_until IS NULL OR k.claimed_until < now())
                   ORDER BY k.created_at, (k.role = 'reviewer') DESC, k.id LIMIT p_limit FOR UPDATE SKIP LOCKED)
  RETURNING h.tenant_id, h.id, v_token;
  PERFORM set_config('app.definer', '', true);
END $$;
