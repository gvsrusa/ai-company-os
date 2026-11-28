import { sql, type Kysely } from 'kysely';

/**
 * Recovery from a failed production check (ADR-0076, amends ADR-0072).
 *
 * - deployment_check_responses: one immutable row per recovery action a person took on a failed
 *   post-release check — a remediation task linked to it, or a rollback deployment requested
 *   from it. Rows are never updated or deleted; whether a response still answers the check is
 *   read from the task and the rollback deployment as they stand (a cancelled task or a failed
 *   rollback no longer does).
 * - Insert guard: the check is a failed one of this deployment (composite FK + outcome); a
 *   rollback response names a deployment that rolls back exactly this one; a task response names
 *   a task of the same company that is not cancelled. Responses to the same check serialise on
 *   a transaction-scoped advisory lock, so at most one rollback that is still open (requested,
 *   approved, in progress or succeeded) answers a check.
 * - A rollback is promoted only while the deployment it rolls back is still the live one: a
 *   requested → approved transition of a rollback is refused once that deployment is no longer
 *   `succeeded` or a later deployment succeeded in the same environment (defense in depth for
 *   the API's check at execution time). Promotion approval itself is unchanged.
 * - Any active member reads; inserting is recorded as the inserting person (the API additionally
 *   requires `signal.write`, and `catalog.write` for a rollback).
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
CREATE TABLE deployment_check_responses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  deployment_id uuid NOT NULL,
  verification_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('remediation_task','rollback')),
  task_id uuid,
  rollback_deployment_id uuid,
  note text CHECK (note IS NULL OR length(note) BETWEEN 1 AND 2000),
  responded_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, id),
  CHECK ((kind = 'remediation_task') = (task_id IS NOT NULL)),
  CHECK ((kind = 'rollback') = (rollback_deployment_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, company_id, deployment_id, verification_id)
    REFERENCES deployment_verifications (tenant_id, company_id, deployment_id, id),
  FOREIGN KEY (tenant_id, company_id, task_id) REFERENCES tasks (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, company_id, rollback_deployment_id)
    REFERENCES deployments (tenant_id, company_id, id),
  FOREIGN KEY (tenant_id, responded_by) REFERENCES memberships (tenant_id, user_id)
);
CREATE UNIQUE INDEX deployment_check_responses_task
  ON deployment_check_responses (tenant_id, verification_id, task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX deployment_check_responses_rollback
  ON deployment_check_responses (tenant_id, rollback_deployment_id)
  WHERE rollback_deployment_id IS NOT NULL;
CREATE INDEX deployment_check_responses_deployment_idx
  ON deployment_check_responses (tenant_id, deployment_id, created_at);

CREATE FUNCTION deployment_check_response_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_outcome text;
  v_rollback record;
  v_task_state text;
BEGIN
  PERFORM pg_advisory_xact_lock(
    hashtextextended('deployment_check_response:' || NEW.verification_id::text, 0));
  SELECT outcome INTO v_outcome FROM deployment_verifications
   WHERE tenant_id = NEW.tenant_id AND id = NEW.verification_id;
  IF v_outcome IS DISTINCT FROM 'failed' THEN
    RAISE EXCEPTION 'a recovery action answers a failed check' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.kind = 'rollback' THEN
    SELECT rolls_back_deployment_id INTO v_rollback FROM deployments
     WHERE tenant_id = NEW.tenant_id AND id = NEW.rollback_deployment_id;
    IF v_rollback.rolls_back_deployment_id IS DISTINCT FROM NEW.deployment_id THEN
      RAISE EXCEPTION 'a rollback response names a rollback of the checked deployment'
        USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM deployment_check_responses r
                 JOIN deployments o ON o.tenant_id = r.tenant_id AND o.id = r.rollback_deployment_id
                WHERE r.tenant_id = NEW.tenant_id AND r.verification_id = NEW.verification_id
                  AND o.status IN ('requested','approved','in_progress','succeeded')) THEN
      RAISE EXCEPTION 'an open rollback already answers this check' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    SELECT state INTO v_task_state FROM tasks WHERE tenant_id = NEW.tenant_id AND id = NEW.task_id;
    IF v_task_state IS NULL OR v_task_state = 'cancelled' THEN
      RAISE EXCEPTION 'a remediation task is an open task' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployment_check_responses_guard BEFORE INSERT ON deployment_check_responses
  FOR EACH ROW EXECUTE FUNCTION deployment_check_response_guard();
CREATE TRIGGER deployment_check_responses_immutable
  BEFORE UPDATE OR DELETE ON deployment_check_responses
  FOR EACH ROW EXECUTE FUNCTION immutable_row();

-- A rollback is promoted only while what it rolls back is still live there.
CREATE FUNCTION deployment_rollback_live_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_prior record;
BEGIN
  SELECT * INTO v_prior FROM deployments p
   WHERE p.tenant_id = NEW.tenant_id AND p.id = NEW.rolls_back_deployment_id;
  IF NOT FOUND OR v_prior.status <> 'succeeded' OR EXISTS (
       SELECT 1 FROM deployments l WHERE l.tenant_id = NEW.tenant_id
          AND l.application_id = NEW.application_id AND l.environment = NEW.environment
          AND l.status = 'succeeded' AND l.id <> v_prior.id
          AND l.finished_at > v_prior.finished_at) THEN
    RAISE EXCEPTION 'a rollback is promoted only while the deployment it rolls back is live'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER deployments_rollback_live_guard BEFORE UPDATE OF status ON deployments
  FOR EACH ROW
  WHEN (OLD.status = 'requested' AND NEW.status = 'approved'
        AND NEW.rolls_back_deployment_id IS NOT NULL)
  EXECUTE FUNCTION deployment_rollback_live_guard();

ALTER TABLE deployment_check_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE deployment_check_responses FORCE ROW LEVEL SECURITY;
CREATE POLICY deployment_check_responses_read ON deployment_check_responses FOR SELECT TO app_runtime
  USING (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member()));
CREATE POLICY deployment_check_responses_insert ON deployment_check_responses FOR INSERT TO app_runtime
  WITH CHECK (tenant_id = auth.current_tenant_id() AND (SELECT auth.is_active_member())
              AND responded_by = auth.current_user_id());

REVOKE ALL ON deployment_check_responses FROM PUBLIC, app_runtime, aicos_worker;
GRANT SELECT, INSERT ON deployment_check_responses TO app_runtime;
`.execute(db);
}
