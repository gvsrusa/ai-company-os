/**
 * ADR-0205: renewing a mandate without new consent, only for more time.
 *
 * - `run_mandate_renewals`: append-only history of expiry-only renewals (old and new expiry, who,
 *   when). A renewal keeps every term and the spend already consumed by the mandate's runs;
 *   anything broader (operations, budget, reviewer, agent, task) needs a new mandate.
 * - The mandate guard now also allows exactly one other change: a later `expires_at` (≤ 31 days
 *   from now, on an active, unexpired-or-just-expired mandate) together with a renewal row in the
 *   same transaction, bumping `version`.
 * - A handoff now also refuses when the reviewer agent is no longer active (retired or paused).
 */
CREATE TABLE run_mandate_renewals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  mandate_id uuid NOT NULL,
  previous_expires_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  renewed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at > previous_expires_at),
  FOREIGN KEY (tenant_id, company_id, mandate_id) REFERENCES run_mandates (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, renewed_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE INDEX run_mandate_renewals_mandate ON run_mandate_renewals (tenant_id, mandate_id, created_at);
CREATE TRIGGER run_mandate_renewals_immutable BEFORE UPDATE OR DELETE ON run_mandate_renewals
  FOR EACH ROW EXECUTE FUNCTION immutable_row();
ALTER TABLE run_mandate_renewals ENABLE ROW LEVEL SECURITY;
ALTER TABLE run_mandate_renewals FORCE ROW LEVEL SECURITY;
REVOKE ALL ON run_mandate_renewals FROM PUBLIC, app_runtime, aicos_worker;
CREATE POLICY run_mandate_renewals_read ON run_mandate_renewals FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY run_mandate_renewals_write ON run_mandate_renewals FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND renewed_by = auth.current_user_id());
GRANT SELECT ON run_mandate_renewals TO app_runtime;
GRANT INSERT (tenant_id, company_id, mandate_id, previous_expires_at, expires_at, renewed_by)
  ON run_mandate_renewals TO app_runtime;

-- Renewal: the sponsor or an owner/admin may move expires_at later (nothing else).
DROP POLICY run_mandates_revoke ON run_mandates;
CREATE POLICY run_mandates_change ON run_mandates FOR UPDATE TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
         AND (sponsor_id = auth.current_user_id()
              OR (SELECT auth.membership_role(auth.current_tenant_id())) IN ('owner','admin')))
  WITH CHECK (tenant_id = auth.current_tenant_id()
              AND (status = 'active' OR revoked_by = auth.current_user_id()));
GRANT UPDATE (expires_at) ON run_mandates TO app_runtime;

CREATE OR REPLACE FUNCTION run_mandate_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.task_id, NEW.sponsor_id, NEW.agent_id, NEW.reviewer_agent_id, NEW.permitted_operations,
      NEW.budget_micros, NEW.review_share_micros, NEW.created_at)
     IS DISTINCT FROM
     (OLD.task_id, OLD.sponsor_id, OLD.agent_id, OLD.reviewer_agent_id, OLD.permitted_operations,
      OLD.budget_micros, OLD.review_share_micros, OLD.created_at) OR OLD.status <> 'active' THEN
    RAISE EXCEPTION 'a mandate''s terms never change; only an active mandate can be renewed or revoked'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'revoked' AND NEW.expires_at = OLD.expires_at THEN
    NEW.revoked_at := clock_timestamp();
  ELSIF NEW.status = 'active' AND NEW.expires_at > OLD.expires_at THEN
    IF NEW.expires_at > clock_timestamp() + interval '31 days' THEN
      RAISE EXCEPTION 'a mandate is renewed for at most 31 days' USING ERRCODE = 'check_violation';
    END IF;
    -- The renewal is recorded in the same transaction (see run_mandate_renewals).
    IF NOT EXISTS (SELECT 1 FROM public.run_mandate_renewals x
                    WHERE x.tenant_id = NEW.tenant_id AND x.mandate_id = NEW.id
                      AND x.previous_expires_at = OLD.expires_at AND x.expires_at = NEW.expires_at) THEN
      RAISE EXCEPTION 'a mandate renewal must be recorded' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    RAISE EXCEPTION 'a mandate changes only by revocation or by a later expiry'
      USING ERRCODE = 'check_violation';
  END IF;
  NEW.version := OLD.version + 1;
  RETURN NEW;
END $$;
