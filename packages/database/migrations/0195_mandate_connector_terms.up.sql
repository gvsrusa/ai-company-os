/**
 * ADR-0210: a mandate's consent covers the connectors the implementer held at approval.
 *
 * - `run_mandates.connector_tools`: the implementer's connector grants (`http:*`, `mcp:*`) copied
 *   from the agent when the mandate is approved, by trigger (never from the request). NULL only on
 *   mandates approved before this migration.
 * - The terms guard now also keeps `connector_tools` unchanged, so an expiry-only renewal cannot
 *   carry a broader connector operation. A mandated or follow-up run is refused at start when the
 *   implementer has since gained a connector grant the mandate does not list: that needs new consent.
 */
ALTER TABLE run_mandates ADD COLUMN connector_tools text[];

CREATE FUNCTION run_mandate_connector_terms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT coalesce(array_agg(t ORDER BY t), '{}'::text[]) INTO NEW.connector_tools
    FROM public.agents a CROSS JOIN LATERAL unnest(a.allowed_tools) t
   WHERE a.tenant_id = NEW.tenant_id AND a.company_id = NEW.company_id AND a.id = NEW.agent_id
     AND t ~ '^(http|mcp):';
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION run_mandate_connector_terms() FROM PUBLIC;
CREATE TRIGGER run_mandates_connector_terms BEFORE INSERT ON run_mandates
  FOR EACH ROW EXECUTE FUNCTION run_mandate_connector_terms();

CREATE OR REPLACE FUNCTION run_mandate_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (NEW.task_id, NEW.sponsor_id, NEW.agent_id, NEW.reviewer_agent_id, NEW.permitted_operations,
      NEW.budget_micros, NEW.review_share_micros, NEW.created_at, NEW.connector_tools)
     IS DISTINCT FROM
     (OLD.task_id, OLD.sponsor_id, OLD.agent_id, OLD.reviewer_agent_id, OLD.permitted_operations,
      OLD.budget_micros, OLD.review_share_micros, OLD.created_at, OLD.connector_tools) OR OLD.status <> 'active' THEN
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
