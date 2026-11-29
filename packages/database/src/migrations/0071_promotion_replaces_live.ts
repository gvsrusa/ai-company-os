import { sql, type Kysely } from 'kysely';

/**
 * A forward promotion approval is bound to the release it will replace (ADR-0084, amends
 * ADR-0038 and ADR-0076).
 *
 * - One release lane per application and environment: every change of a deployment's status
 *   into or out of what decides "live" (approved, succeeded, rolled_back) takes a
 *   transaction-scoped advisory lock on the lane first. A promotion takes the same lock (without
 *   waiting) before it reads the live deployment, so a completion and a promotion in the same
 *   lane never interleave: one commits before the other reads.
 * - Promotion under an approval whose target records `replaces` (the deployment live when it was
 *   requested, or null for a first launch) is refused unless that deployment is still the live
 *   one: the latest `succeeded` deployment of the lane, by finish time. Identity is the
 *   deployment id, so a redeployment of the same revision still counts as an intervening
 *   release.
 * - A production approval whose target has no `replaces` (requested before this binding) is
 *   refused: it needs a fresh review. Other environments keep their earlier rule.
 *
 * No data changes; open approvals keep their rows and are refused only when executed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE FUNCTION deployment_live_lane() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_target jsonb;
  v_live uuid;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (NEW.status IN ('approved','succeeded','rolled_back') OR OLD.status = 'succeeded') THEN
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(
    hashtextextended('deployment-live:' || NEW.application_id::text || ':' || NEW.environment, 0));
  IF OLD.status = 'requested' AND NEW.status = 'approved' AND NEW.approval_request_id IS NOT NULL THEN
    SELECT r.target INTO v_target FROM approval_requests r
     WHERE r.id = NEW.approval_request_id AND r.tenant_id = NEW.tenant_id
       AND r.action = 'deployment.promote';
    IF v_target IS NOT NULL AND v_target ? 'replaces' THEN
      SELECT l.id INTO v_live FROM deployments l
       WHERE l.tenant_id = NEW.tenant_id AND l.application_id = NEW.application_id
         AND l.environment = NEW.environment AND l.status = 'succeeded'
       ORDER BY l.finished_at DESC NULLS LAST, l.created_at DESC, l.id DESC
       LIMIT 1;
      IF (v_target->'replaces'->>'deploymentId') IS DISTINCT FROM v_live::text THEN
        RAISE EXCEPTION 'the release this promotion was approved to replace is no longer live'
          USING ERRCODE = 'check_violation';
      END IF;
    ELSIF v_target IS NOT NULL AND NEW.environment = 'production' THEN
      RAISE EXCEPTION 'a production promotion approval names the release it replaces'
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
-- Named to fire before the other deployment guards (triggers fire in name order), so the lane
-- is held before any of them reads what is live.
CREATE TRIGGER deployments_0_live_lane BEFORE UPDATE OF status ON deployments
  FOR EACH ROW EXECUTE FUNCTION deployment_live_lane();
`.execute(db);
}
