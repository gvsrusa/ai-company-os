import { sql, type Kysely } from 'kysely';

/**
 * Sole approver (ADR-0050). A company may let the requester of a gated action, or the person who
 * started the requesting run, decide it — only while no other active member holds the policy's
 * approver role, and only when the company's policy for that action allows it. Such a decision is
 * stored with `sole_approver = true` so the exception stays visible in the record and the audit.
 *
 * The separation-of-duties trigger keeps refusing self-decisions in every other case, and refuses
 * the flag on any decision that is not a self-decision, so the flag always means what it says.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
ALTER TABLE approval_policies ADD COLUMN allow_sole_approver boolean NOT NULL DEFAULT false;
GRANT UPDATE (allow_sole_approver) ON approval_policies TO app_runtime;

ALTER TABLE approval_decisions ADD COLUMN sole_approver boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION approval_decision_separation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_type text; v_by uuid; v_run uuid; v_company uuid; v_action text;
  v_self boolean; v_role text; v_allowed boolean; v_others integer;
BEGIN
  SELECT a.requested_by_type, a.requested_by_id, a.run_id, a.company_id, a.action
    INTO v_type, v_by, v_run, v_company, v_action
    FROM approval_requests a WHERE a.id = NEW.request_id AND a.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'approval request % not found', NEW.request_id USING ERRCODE = 'foreign_key_violation';
  END IF;
  v_self := (v_type = 'human' AND v_by = NEW.actor_id)
    OR (v_run IS NOT NULL AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.id = v_run AND r.initiated_by = NEW.actor_id));
  IF NOT v_self THEN
    IF NEW.sole_approver THEN
      RAISE EXCEPTION 'sole_approver is only for a decision on your own request' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT NEW.sole_approver THEN
    IF v_type = 'human' AND v_by = NEW.actor_id THEN
      RAISE EXCEPTION 'a requester cannot decide their own approval request' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RAISE EXCEPTION 'the person who started the requesting run cannot decide it' USING ERRCODE = 'insufficient_privilege';
  END IF;
  -- The exception: the company allows it and nobody else could decide.
  SELECT p.allow_sole_approver, p.approver_role INTO v_allowed, v_role
    FROM approval_policies p
   WHERE p.tenant_id = NEW.tenant_id AND p.company_id = v_company AND p.action = v_action;
  IF NOT COALESCE(v_allowed, false) THEN
    RAISE EXCEPTION 'this company does not allow a sole approver for %', v_action USING ERRCODE = 'insufficient_privilege';
  END IF;
  SELECT count(*) INTO v_others FROM memberships m
   WHERE m.tenant_id = NEW.tenant_id AND m.state = 'active' AND m.user_id <> NEW.actor_id
     AND (CASE m.role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 WHEN 'member' THEN 1 ELSE 0 END)
      >= (CASE v_role WHEN 'owner' THEN 3 WHEN 'admin' THEN 2 ELSE 1 END);
  IF v_others > 0 THEN
    RAISE EXCEPTION 'another member can decide this request' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
`.execute(db);
}
